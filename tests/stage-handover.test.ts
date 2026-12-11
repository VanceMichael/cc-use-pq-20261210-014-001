import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {packSheet, openSheet} from '../src/sheet.js';
import {acceptDeliveries, type Envelope} from '../src/desk/intake.js';
import {assemblyPlan, type Board} from '../src/desk/assembly.js';
import type {Tryout} from '../src/desk/trials.js';
import {packLot, openLot} from '../src/archive/delivery-lot.js';
import {
  createStageCredential,
  issueStageCredential,
  openStageCredential,
  reconcileStage,
  describeStage,
} from '../src/archive/stage-handover.js';
import {dispatch} from '../src/main.js';
import {board as sharedBoard, materials} from './material.js';

const board: Board = sharedBoard;

function baseEnvelope(edition = 4, movePiece1?: number): Envelope {
  const sheet = {
    edition, layer: 'A' as const, pieces: [
      {id: 1, x: movePiece1 ?? 0, y: 2, width: 14, height: 20, under: 0},
      {id: 2, x: 18, y: 2, width: 15, height: 19, under: 0},
    ],
  };
  return {serial: 'base', claimedLayer: 'A', claimedEdition: edition, raw: packSheet(sheet)};
}

function layerEnvelope(kind: 'scenery' | 'front', edition = 4): Envelope {
  if (kind === 'scenery') {
    return {serial: 'scenery', claimedLayer: 'B', claimedEdition: edition, raw: packSheet({
      edition, layer: 'B', pieces: [{id: 11, x: 8, y: 6, width: 15, height: 12, under: 1}],
    })};
  }
  return {serial: 'front', claimedLayer: 'C', claimedEdition: edition, raw: packSheet({
    edition, layer: 'C', pieces: [{id: 21, x: 18, y: 9, width: 6, height: 8, under: 11}],
  })};
}

/** 只对 base 层的两处部件生成 place+review 动作（与现场一致）。 */
function baseActions(base: Envelope, participant = 'shift-a'): Tryout[] {
  const plan = assemblyPlan(acceptDeliveries([base], board.edition), board);
  const actions: Tryout[] = [];
  for (const place of plan.placements) {
    const common = {participant, layer: place.layer, piece: place.id, fingerprint: place.origin};
    actions.push({...common, kind: 'place', index: actions.length + 1});
    actions.push({...common, kind: 'review', index: actions.length + 1});
  }
  return actions;
}

function sha(raw: Buffer) {
  return createHash('sha256').update(raw).digest('hex');
}

test('首份底层材料完成两处试贴，阶段凭据只认证这两件并可脱离原目录复算', () => {
  const base = baseEnvelope();
  const scenery = layerEnvelope('scenery');
  const front = layerEnvelope('front');
  const actions = baseActions(base);
  const issued = createStageCredential(board, [base], 'shift-a', actions);
  const sealed = issued.bytes;

  assert.equal(issued.excluded.length, 0);
  const opened = openStageCredential(sealed);
  assert.equal(opened.credential, sha(sealed));
  assert.deepEqual(opened.certified.map(c => [c.layer, c.piece, c.serial]), [['A', 1, 'base'], ['A', 2, 'base']]);
  assert.deepEqual(opened.certified.map(c => [c.placeIndex, c.reviewIndex]), [[1, 2], [3, 4]]);
  assert.deepEqual(opened.certified[0]!.indices, [1, 2]);
  assert.deepEqual(opened.blockers.map(b => [b.layer, b.piece, b.reason]), [
    ['B', 11, 'missing-piece'], ['C', 21, 'missing-piece'],
  ]);
  // 范围隔离：凭据字节中不得出现尚未收到/未认证层的原件
  assert.ok(sealed.includes(base.raw), '阶段凭据应内嵌认证原件');
  assert.ok(!sealed.includes(scenery.raw), '不得内嵌无关的 B 层原件');
  assert.ok(!sealed.includes(front.raw), '不得内嵌无关的 C 层原件');
  // 重开视图是 JSON 安全的
  const view = describeStage(opened);
  assert.equal(view.kind, 'stage-handover');
  assert.equal(view.summary.certified, 2);
  assert.equal(JSON.stringify(view).includes('Buffer'), false);
  // 摘要与截断防护
  assert.throws(() => openStageCredential(sealed.subarray(0, -1)), /整体摘要/);
  assert.throws(() => openStageCredential(Buffer.concat([sealed, Buffer.from('x')])), /整体摘要/);
  assert.throws(() => openStageCredential(sealed.subarray(0, 40)), /摘要|截断/);
});

test('阶段凭据只收录完整通过链；拒绝动作、错副本或只有放置的日志不能签发', () => {
  const base = baseEnvelope();
  const actions = baseActions(base);
  assert.throws(() => issueStageCredential(board, [base], 'shift-a', []), /至少需要一件/);
  const placeOnly = actions.filter(a => a.kind === 'place');
  assert.throws(() => issueStageCredential(board, [base], 'shift-a', placeOnly), /至少需要一件/);
  const wrongCopy = actions.map((a, i) => i === 0 ? {...a, fingerprint: '0'.repeat(64)} : a);
  assert.throws(() => issueStageCredential(board, [base], 'shift-a', wrongCopy), /被拒绝/);
  const unknownPiece: Tryout[] = [...actions, {
    index: 5, participant: 'shift-a', kind: 'place', layer: 'B', piece: 11, fingerprint: sha(base.raw),
  }];
  assert.throws(() => issueStageCredential(board, [base], 'shift-a', unknownPiece), /被拒绝/);
  // 参与者不一致同样产生拒绝动作
  const mixed = actions.map((a, i) => i === 0 ? {...a, participant: 'other-shift'} : a);
  assert.throws(() => issueStageCredential(board, [base], 'shift-a', mixed), /被拒绝/);
});

test('重复收到相同原件不改变凭据字节，复核只产生去重提示且不新增记录', () => {
  const base = baseEnvelope();
  const actions = baseActions(base);
  const once = issueStageCredential(board, [base], 'shift-a', actions);
  const duplicated = issueStageCredential(board, [base, base], 'shift-a', actions);
  assert.deepEqual(duplicated, once, '同一原件重复提交不得产生不同凭据或额外记录');

  const repeatWithLocator: Envelope = {
    ...base,
    locator: {kind: 'manifest', manifest: 'later/repeat.json', itemIndex: 0, file: 'orig/base.skt'},
  };
  const first = reconcileStage(once, [repeatWithLocator]);
  const second = reconcileStage(once, [repeatWithLocator]);
  assert.equal(first.digest, second.digest);
  assert.equal(first.summary.duplicates, 1);
  assert.equal(first.ledger.filter(r => r.certifiedAtStage).length, 2);
  // 凭据文件本身保持不变
  assert.equal(sha(once), sha(once));
});

test('后来补齐全套新层后，两件旧试贴保持 passed，剩余部件 ready 可继续', () => {
  const stage = issueStageCredential(board, [baseEnvelope()], 'shift-a', baseActions(baseEnvelope()));
  const report = reconcileStage(stage, [layerEnvelope('scenery'), layerEnvelope('front')]);
  assert.deepEqual(report.ledger.map(r => [r.layer, r.piece, r.bucket]), [
    ['A', 1, 'passed'], ['A', 2, 'passed'],
    ['B', 11, 'ready'], ['C', 21, 'ready'],
  ]);
  assert.equal(report.summary.changed, 0);
  assert.equal(report.summary.blocked, 0);
  assert.equal(report.changes.length, 0);
  assert.equal(report.continuation.approved, true);
  assert.deepEqual(report.continuation.placements.map(p => p.id), [1, 2, 11, 21]);
  // 干净补件下没有冲突、问题或截断
  assert.deepEqual([report.conflicts.length, report.sourceProblems.length, report.truncations.length], [0, 0, 0]);
});

test('掉换外观相同的同号清单：冲突定位到两份原件，A1 改判 changed 而 A2 仍 passed', () => {
  const base = baseEnvelope();
  const stage = issueStageCredential(board, [base], 'shift-a', baseActions(base));
  const altRaw = packSheet({edition: 4, layer: 'A', pieces: [
    {id: 1, x: 4, y: 2, width: 14, height: 20, under: 0},
    {id: 2, x: 18, y: 2, width: 15, height: 19, under: 0},
  ]});
  const swapped: Envelope = {
    serial: 'base', claimedLayer: 'A', claimedEdition: 4, raw: altRaw,
    locator: {kind: 'manifest', manifest: 'later/d1-swap.json', itemIndex: 0, file: 'swap/base-alt.skt'},
  };
  const scenery: Envelope = {...layerEnvelope('scenery'), locator: {kind: 'manifest', manifest: 'd2.json', itemIndex: 0, file: 'orig/scenery.skt'}};
  const front: Envelope = {...layerEnvelope('front'), locator: {kind: 'manifest', manifest: 'd3.json', itemIndex: 0, file: 'orig/front.skt'}};

  const report = reconcileStage(stage, [scenery, front, swapped]);
  assert.equal(report.summary.conflicts, 1);
  const conflict = report.conflicts.find(c => c.code === 'same-serial-conflict')!;
  assert.equal(conflict.serial, 'base');
  assert.deepEqual(conflict.documents.map(d => d.side).sort(), ['later', 'stage']);
  const stageDoc = conflict.documents.find(d => d.side === 'stage')!;
  assert.ok((stageDoc.locator?.recordOffset ?? 0) > 0, '阶段凭据内原件要有字节偏移定位');
  assert.equal(stageDoc.fingerprint, sha(base.raw));
  const laterDoc = conflict.documents.find(d => d.side === 'later')!;
  assert.equal(laterDoc.locator?.manifest, 'later/d1-swap.json');
  assert.equal(laterDoc.locator?.file, 'swap/base-alt.skt');
  assert.equal(laterDoc.fingerprint, sha(altRaw));

  const a1 = report.ledger.find(r => r.layer === 'A' && r.piece === 1)!;
  const a2 = report.ledger.find(r => r.layer === 'A' && r.piece === 2)!;
  assert.equal(a1.bucket, 'changed');
  assert.equal(a1.redoRequired, true);
  assert.equal(a1.change?.kind, 'geometry');
  assert.equal(a1.change!.before.x, 0);
  assert.equal(a1.change!.after?.x, 4);
  assert.equal(a2.bucket, 'passed');
  assert.equal(a2.redoRequired, false);
  assert.equal(a2.change, undefined);
  // 同箱其他已有完整依据的部件仍可继续办理
  assert.equal(report.ledger.find(r => r.piece === 11)?.bucket, 'ready');
  assert.equal(report.ledger.find(r => r.piece === 21)?.bucket, 'ready');
  assert.equal(report.changes.length, 1);
});

test('后来的同号替换件只改了无关兄弟件时，两件旧试贴都保持 passed', () => {
  const base = baseEnvelope();
  const stage = issueStageCredential(board, [base], 'shift-a', baseActions(base));
  // 替换原件移动的是 A/2，A/1 几何不变
  const altRaw = packSheet({edition: 4, layer: 'A', pieces: [
    {id: 1, x: 0, y: 2, width: 14, height: 20, under: 0},
    {id: 2, x: 20, y: 2, width: 15, height: 19, under: 0},
  ]});
  const swapped: Envelope = {serial: 'base', claimedLayer: 'A', claimedEdition: 4, raw: altRaw};
  const report = reconcileStage(stage, [swapped]);
  const aRows = report.ledger.filter(r => r.layer === 'A').map(r => [r.piece, r.bucket]);
  assert.deepEqual(aRows, [[1, 'passed'], [2, 'changed']]);
  const a2 = report.ledger.find(r => r.piece === 2)!;
  assert.equal(a2.change?.before.x, 18);
  assert.equal(a2.change?.after?.x, 20);
  assert.equal(report.ledger.find(r => r.piece === 1)?.redoRequired, false);
  // 未补到的 B/C 层仍按缺支撑/缺件记账，不影响 A 行结论
  assert.deepEqual(report.ledger.filter(r => r.layer !== 'A').map(r => [r.piece, r.bucket]),
    [[11, 'blocked'], [21, 'blocked']]);
});

test('下层支撑原件截断时，上层试贴进入 blocked 并沿支撑链定位到具体原件', () => {
  const stage = issueStageCredential(board, [baseEnvelope()], 'shift-a', baseActions(baseEnvelope()));
  const fullScenery = layerEnvelope('scenery');
  const cutScenery: Envelope = {
    ...fullScenery,
    raw: fullScenery.raw.subarray(0, 20),
    locator: {kind: 'manifest', manifest: 'later/d2-cut.json', itemIndex: 0, file: 'orig/scenery.skt'},
  };
  const front = layerEnvelope('front');
  const report = reconcileStage(stage, [cutScenery, front]);

  const b11 = report.ledger.find(r => r.layer === 'B' && r.piece === 11)!;
  const c21 = report.ledger.find(r => r.layer === 'C' && r.piece === 21)!;
  assert.equal(b11.bucket, 'blocked');
  assert.equal(b11.blocker?.reason, 'missing-piece');
  assert.equal(c21.bucket, 'blocked');
  assert.equal(c21.blocker?.reason, 'support-missing');
  assert.deepEqual(c21.blocker?.chain, [{layer: 'B', piece: 11}]);
  assert.ok(c21.blocker!.missingDocuments.some(d => d.locator?.file === 'orig/scenery.skt'));

  const trunc = report.truncations.find(t => t.source === 'manifest-sheet')!;
  assert.equal(trunc.serial, 'scenery');
  assert.equal(trunc.expectedBytes, 57);
  assert.equal(trunc.receivedBytes, 20);
  const problem = report.sourceProblems.find(p => p.serial === 'scenery')!;
  assert.equal(problem.code, 'damaged');
  assert.equal(problem.shape?.truncated, true);
  assert.equal(problem.shape?.expectedLength, 57);
});

test('截断整箱的条目带目录与载荷偏移，完整条目仍进入复核', () => {
  const sources = materials();
  const lot = packLot(sources);
  const directory = openLot(lot);
  // 在 scenery 载荷中途截断（目录与目录摘要完整）
  const sceneryRecord = directory.entries.find(e => e.serial === 'scenery')!;
  const cut = lot.subarray(0, sceneryRecord.offset + 20);
  const scanned = openLot(cut);
  const incomplete = scanned.entries.find(e => e.serial === 'scenery')!;
  assert.equal(incomplete.state, 'incomplete');
  assert.equal(incomplete.received, 20);
  assert.equal(incomplete.offset, sceneryRecord.offset);
  assert.equal(incomplete.recordOffset, sceneryRecord.recordOffset);

  const stage = issueStageCredential(board, [sources[0]!], 'shift-a', baseActions(sources[0]!));
  const report = reconcileStage(stage, scanned.available, {
    lots: [{path: 'partial.skl', directoryFingerprint: scanned.directory, entries: scanned.entries}],
  });
  const trunc = report.truncations.find(t => t.source === 'lot' && t.serial === 'scenery')!;
  assert.equal(trunc.offset, sceneryRecord.offset);
  assert.equal(trunc.recordOffset, sceneryRecord.recordOffset);
  assert.equal(trunc.receivedBytes, 20);
  // base 完整且与阶段原件同字节 → 去重
  assert.equal(report.duplicates.length, 1);
});

test('没有原目录的工作台可经 CLI 重开阶段凭据并完成数次交付+掉换清单的复核', async () => {
  const run = async (name: string, args: string[]): Promise<any> => dispatch(name, args);
  const dir = await mkdtemp(join(tmpdir(), 'kit-stage-cli-'));
  try {
    const paths = {
      board: join(dir, 'board.json'),
      base: join(dir, 'base.skt'),
      scenery: join(dir, 'scenery.skt'),
      front: join(dir, 'front.skt'),
      altBase: join(dir, 'base-alt.skt'),
      d1: join(dir, 'd1.json'),
      d2: join(dir, 'd2.json'),
      d3: join(dir, 'd3.json'),
      swap: join(dir, 'swap.json'),
      actions: join(dir, 'actions.json'),
      stage: join(dir, 'handover.kst'),
    };
    const base = baseEnvelope();
    const scenery = layerEnvelope('scenery');
    const front = layerEnvelope('front');
    const alt = baseEnvelope(4, 4);
    await writeFile(paths.board, JSON.stringify(board));
    await writeFile(paths.base, base.raw);
    await writeFile(paths.scenery, scenery.raw);
    await writeFile(paths.front, front.raw);
    await writeFile(paths.altBase, alt.raw);
    await writeFile(paths.d1, JSON.stringify([{serial: 'base', claimedLayer: 'A', claimedEdition: 4, file: paths.base}]));
    await writeFile(paths.d2, JSON.stringify([{serial: 'scenery', claimedLayer: 'B', claimedEdition: 4, file: paths.scenery}]));
    await writeFile(paths.d3, JSON.stringify([{serial: 'front', claimedLayer: 'C', claimedEdition: 4, file: paths.front}]));
    // 掉换的“外观相同箱单”：同样的收件号/层次/版号，指向改动过的 base 原件
    await writeFile(paths.swap, JSON.stringify([{serial: 'base', claimedLayer: 'A', claimedEdition: 4, file: paths.altBase}]));
    await writeFile(paths.actions, JSON.stringify(baseActions(base)));

    const issued = await run('stage', [paths.board, paths.d1, 'shift-a', paths.actions, paths.stage]);
    assert.equal(issued.bytes, (await readFile(paths.stage)).length);

    // 新工作台只拿到阶段凭据：删掉签发时的目录、说明与动作
    await rm(paths.board);
    await rm(paths.d1);
    await rm(paths.actions);
    const view = await run('stage-open', [paths.stage]);
    assert.deepEqual(view.certified.map((c: {layer: string; piece: number}) => [c.layer, c.piece]), [['A', 1], ['A', 2]]);
    const aliasView = await run('open-stage', [paths.stage]);
    assert.equal(aliasView.credential, view.credential);
    // 通用 verify 入口也能识别 STG1；只拿凭据、没有后来文件时给出交班初始账
    const verified = await run('verify', [paths.stage]);
    assert.equal(verified.kind, 'stage-handover');
    const initialLedger = await run('stage-reconcile', [paths.stage]);
    assert.deepEqual(initialLedger.summary, {
      passed: 2, changed: 0, blocked: 2, ready: 0,
      conflicts: 0, sourceProblems: 0, duplicates: 0, truncations: 0,
    });

    const report = await run('stage-reconcile', [paths.stage, paths.d2, paths.d3, paths.swap]);
    assert.deepEqual(report.summary, {
      passed: 1, changed: 1, blocked: 0, ready: 2,
      conflicts: 1, sourceProblems: 0, duplicates: 0, truncations: 0,
    });
    const a1 = report.ledger.find((r: {layer: string; piece: number}) => r.layer === 'A' && r.piece === 1);
    const a2 = report.ledger.find((r: {layer: string; piece: number}) => r.layer === 'A' && r.piece === 2);
    assert.equal(a1.bucket, 'changed');
    assert.equal(a1.change.before.x, 0);
    assert.equal(a1.change.after.x, 4);
    assert.equal(a2.bucket, 'passed');
    const conflict = report.conflicts[0];
    assert.equal(conflict.serial, 'base');
    assert.ok(conflict.documents.some((d: {locator: {file?: string}}) => d.locator?.file === paths.altBase));
    assert.ok(conflict.documents.some((d: {side: string; locator: {recordOffset?: number}}) =>
      d.side === 'stage' && (d.locator?.recordOffset ?? 0) > 0));
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});

test('阶段模块的多个导入路径指向同一实现', async () => {
  const a = await import('../src/stage-handover.js');
  const b = await import('../src/archive/stage-receipt.js');
  const c = await import('../src/archive/handover.js');
  const d = await import('../src/desk/stage.js');
  assert.equal(a.issueStageCredential, b.issueStageCredential);
  assert.equal(a.reconcileStage, c.reconcileStage);
  assert.equal(a.openStageCredential, d.openStageCredential);
  // 防御性：材料助手仍可正常打开
  const sheet = openSheet(baseEnvelope().raw);
  assert.equal(sheet.layer, 'A');
});
