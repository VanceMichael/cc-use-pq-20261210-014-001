/**
 * 阶段凭据跨班交接验收脚本（pq-20261210-014-001 场景）。
 *
 * 完整重演题述验收：
 *  1. 同一箱来件拆成数次交付：首批只有 base（A 层两件），完成两处试贴并签发 STG1 阶段凭据；
 *  2. 后来的 d2/d3 交付 B/C 层，其中一份清单被“外观相同的另一张箱单”掉换
 *     （同收件号 base、同层次同版号，字节内容不同，A/1 坐标已变）；
 *  3. 再制造一份截断的层原件与一个中途截断的整箱，验证文件截断可定位到具体原件；
 *  4. 在没有原目录/工作台说明/动作文件的新台上仅用阶段凭据重开并复核；
 *  5. 断言账本能区分 passed / changed / blocked，且凭据不含未确认或无关部件内容。
 *
 * 运行：npm run stage-acceptance
 */
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import { dispatch } from '../src/main.js';
import { packSheet } from '../src/sheet.js';
import { acceptDeliveries } from '../src/desk/intake.js';
import { assemblyPlan } from '../src/desk/assembly.js';
import { packLot } from '../src/archive/delivery-lot.js';
import { board } from '../tests/material.js';
import type { Tryout } from '../src/desk/trials.js';
import type { Envelope } from '../src/desk/intake.js';

const run = (name: string, args: string[]): Promise<any> => dispatch(name, args) as Promise<any>;
const sha = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');

function writeManifest(path: string, items: unknown[]) {
  return writeFile(path, JSON.stringify(items));
}

/** 按 base 层实际可拼装部件生成 place+review 动作（与现场试贴一致）。 */
function baseTrialActions(base: Envelope, participant: string): Tryout[] {
  const plan = assemblyPlan(acceptDeliveries([base], board.edition), board);
  const actions: Tryout[] = [];
  for (const piece of plan.placements) {
    const common = {participant, layer: piece.layer, piece: piece.id, fingerprint: piece.origin};
    actions.push({...common, kind: 'place', index: actions.length + 1});
    actions.push({...common, kind: 'review', index: actions.length + 1});
  }
  return actions;
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'pq-stage-accept-'));
  const out: Record<string, unknown> = {root};
  try {
    const dirs = {
      orig: join(root, 'originals'),
      mani: join(root, 'manifests'),
      later: join(root, 'later'),
      swap: join(root, 'swap-box'),
      cut: join(root, 'cut'),
      bench: join(root, 'bench'),
    };
    await Promise.all(Object.values(dirs).map(d => mkdir(d, {recursive: true})));

    // ---- 同一组来件的合成原件 ----
    const baseRaw = packSheet({edition: 4, layer: 'A', pieces: [
      {id: 1, x: 0, y: 2, width: 14, height: 20, under: 0},
      {id: 2, x: 18, y: 2, width: 15, height: 19, under: 0},
    ]});
    const sceneryRaw = packSheet({edition: 4, layer: 'B', pieces: [
      {id: 11, x: 8, y: 6, width: 15, height: 12, under: 1},
    ]});
    const frontRaw = packSheet({edition: 4, layer: 'C', pieces: [
      {id: 21, x: 18, y: 9, width: 6, height: 8, under: 11},
    ]});
    // 掉换箱单里的“同款” base：外观件号一致，但 A/1 右移 4（原先判断必须变更）
    const swappedBaseRaw = packSheet({edition: 4, layer: 'A', pieces: [
      {id: 1, x: 4, y: 2, width: 14, height: 20, under: 0},
      {id: 2, x: 18, y: 2, width: 15, height: 19, under: 0},
    ]});

    const p = {
      board: join(root, 'board.json'),
      actions: join(root, 'stage-actions.json'),
      base: join(dirs.orig, 'base.skt'),
      scenery: join(dirs.orig, 'scenery.skt'),
      front: join(dirs.orig, 'front.skt'),
      swappedBase: join(dirs.swap, 'base-lookalike.skt'),
      d1: join(dirs.mani, 'delivery-1-base.json'),
      d2: join(dirs.mani, 'delivery-2-scenery.json'),
      d3: join(dirs.mani, 'delivery-3-front.json'),
      swapList: join(dirs.later, 'delivery-1-swap-lookalike.json'),
      repeatList: join(dirs.later, 'repeat-base.json'),
      cutScenery: join(dirs.cut, 'scenery-truncated.skt'),
      cutD2: join(dirs.cut, 'delivery-2-scenery-cut.json'),
      partialLot: join(dirs.cut, 'box-partial.skl'),
      stage: join(dirs.bench, 'shift-a-stage.kst'),
    };
    await writeFile(p.board, JSON.stringify(board));
    await writeFile(p.base, baseRaw);
    await writeFile(p.scenery, sceneryRaw);
    await writeFile(p.front, frontRaw);
    await writeFile(p.swappedBase, swappedBaseRaw);

    const baseEnv: Envelope = {serial: 'base', claimedLayer: 'A', claimedEdition: 4, raw: baseRaw};
    await writeFile(p.actions, JSON.stringify(baseTrialActions(baseEnv, 'shift-a')));

    // ---- 拆成数次交付：首批清单只含 base ----
    await writeManifest(p.d1, [{serial: 'base', claimedLayer: 'A', claimedEdition: 4, file: p.base}]);
    await writeManifest(p.d2, [{serial: 'scenery', claimedLayer: 'B', claimedEdition: 4, file: p.scenery}]);
    await writeManifest(p.d3, [{serial: 'front', claimedLayer: 'C', claimedEdition: 4, file: p.front}]);
    // 后来的重复接收：同一 base 原件再交一次（不得产生额外记录）
    await writeManifest(p.repeatList, [{serial: 'base', claimedLayer: 'A', claimedEdition: 4, file: p.base}]);
    // 掉换的清单：与首张清单外观同构（同收件号/层次/版号），指向另一箱的改动原件
    await writeManifest(p.swapList, [{serial: 'base', claimedLayer: 'A', claimedEdition: 4, file: p.swappedBase}]);
    // 截断的 B 层原件（只收到前 20 字节，完整应为 57 字节）
    await writeFile(p.cutScenery, sceneryRaw.subarray(0, 20));
    await writeManifest(p.cutD2, [{serial: 'scenery', claimedLayer: 'B', claimedEdition: 4, file: p.cutScenery}]);
    // 中途截断的整箱（目录完整，scenery 载荷只到 +30）
    const lot = packLot([{serial: 'scenery', claimedLayer: 'B', claimedEdition: 4, raw: sceneryRaw}]);
    const payloadStart = 9 + (8 + 'scenery'.length + 32) + 32;
    await writeFile(p.partialLot, lot.subarray(0, payloadStart + 30));

    // ---- 第一班签发阶段凭据（CLI 正式入口） ----
    const issued = await run('stage', [p.board, p.d1, 'shift-a', p.actions, p.stage]);
    assert.equal(issued.bytes, 1876, '阶段凭据字节数应稳定（本场景固定）');
    assert.deepEqual(issued.certified.map((c: any) => [c.layer, c.piece]), [['A', 1], ['A', 2]]);

    // 范围隔离：凭据内有 base 原件字节，但绝不含 B/C 或掉换件的内容
    const stageBytes = await readFile(p.stage);
    assert.ok(stageBytes.includes(baseRaw));
    assert.ok(!stageBytes.includes(sceneryRaw), '阶段凭据不得包含未认证的 B 层内容');
    assert.ok(!stageBytes.includes(frontRaw), '阶段凭据不得包含与两处试贴无关的 C 层内容');
    assert.ok(!stageBytes.includes(swappedBaseRaw), '后来掉换件更不得进入阶段凭据');

    // ---- 新台没有原目录：删掉签发时的工作台说明、首张清单和动作文件 ----
    await rm(p.board);
    await rm(p.d1);
    await rm(p.actions);
    const reopened = await run('stage-open', [p.stage]);
    assert.equal(reopened.kind, 'stage-handover');
    assert.deepEqual(reopened.certified.map((c: any) => [c.layer, c.piece]), [['A', 1], ['A', 2]]);
    assert.equal(reopened.summary.certified, 2);
    // 别名命令同样可用
    assert.equal((await run('open-stage', [p.stage])).credential, reopened.credential);
    out.stageCredential = reopened.credential;

    // ---- 接班人复核一：d2/d3 齐套 + 重复 base + 掉换清单 ----
    const review = await run('stage-reconcile', [
      p.stage, p.d2, p.d3, p.repeatList, p.swapList,
    ]);
    assert.deepEqual(review.summary, {
      passed: 1, changed: 1, blocked: 0, ready: 2,
      conflicts: 1, sourceProblems: 0, duplicates: 1, truncations: 0,
    });
    const row = (layer: string, piece: number) =>
      review.ledger.find((r: any) => r.layer === layer && r.piece === piece);
    assert.equal(row('A', 2).bucket, 'passed', 'A/2 未受补件影响，应保持通过且不重做');
    assert.equal(row('A', 2).redoRequired, false);
    assert.equal(row('A', 1).bucket, 'changed', '掉换材料证明 A/1 原判断必须变更');
    assert.equal(row('A', 1).redoRequired, true);
    assert.equal(row('A', 1).change.before.x, 0);
    assert.equal(row('A', 1).change.after.x, 4);
    assert.equal(row('B', 11).bucket, 'ready', '冲突只涉及 base 同号，B 依据完整可继续');
    assert.equal(row('C', 21).bucket, 'ready');
    const conflict = review.conflicts[0];
    assert.equal(conflict.code, 'same-serial-conflict');
    assert.equal(conflict.serial, 'base');
    const stageDoc = conflict.documents.find((d: any) => d.side === 'stage');
    const swapDoc = conflict.documents.find((d: any) => d.locator?.file === p.swappedBase);
    const repeatDoc = conflict.documents.find((d: any) => d.locator?.file === p.base);
    assert.ok(stageDoc.locator.recordOffset > 0, '冲突要定位到阶段凭据内具体记录偏移');
    assert.equal(swapDoc.locator.manifest, p.swapList, '冲突要定位到掉换清单条目');
    assert.equal(swapDoc.locator.itemIndex, 0);
    assert.equal(repeatDoc.fingerprint, sha(baseRaw), '重复原件与阶段原件同指纹');
    assert.equal(review.duplicates[0].matchesStage, true);
    out.reconcileSwapped = {
      summary: review.summary,
      ledger: review.ledger.map((r: any) => ({layer: r.layer, piece: r.piece, bucket: r.bucket, redoRequired: r.redoRequired})),
      conflictDocuments: conflict.documents.map((d: any) => ({
        side: d.side, serial: d.serial, fingerprint: d.fingerprint.slice(0, 16),
        locator: d.locator,
      })),
      digest: review.digest,
    };

    // 重复复核结果稳定（只读，不产生新记录）
    const reviewAgain = await run('stage-check', [p.stage, p.d2, p.d3, p.repeatList, p.swapList]);
    assert.equal(reviewAgain.digest, review.digest);

    // ---- 接班人复核二：B 层原件截断 + C 完整 + 截断整箱 ----
    const blocked = await run('stage-reconcile', [p.stage, p.cutD2, p.d3, p.partialLot]);
    assert.equal(blocked.summary.changed, 0);
    assert.equal(blocked.summary.passed, 2, '阶段两件仍可凭密封凭据通过');
    assert.equal(blocked.summary.blocked, 2);
    assert.equal(blocked.summary.truncations, 2, '清单截断件 + 整箱截断条目各一');
    const b11 = blocked.ledger.find((r: any) => r.layer === 'B' && r.piece === 11);
    const c21 = blocked.ledger.find((r: any) => r.layer === 'C' && r.piece === 21);
    assert.equal(b11.bucket, 'blocked');
    assert.equal(b11.blocker.reason, 'missing-piece');
    assert.equal(c21.bucket, 'blocked');
    assert.equal(c21.blocker.reason, 'support-missing');
    assert.deepEqual(c21.blocker.chain, [{layer: 'B', piece: 11}], '要能沿支撑链指出缺的是 B/11');
    assert.ok(c21.blocker.missingDocuments.some((d: any) => d.locator?.file === p.cutScenery),
      '支撑缺件要定位到被截断的具体原件文件');
    const manifestCut = blocked.truncations.find((t: any) => t.source === 'manifest-sheet');
    assert.equal(manifestCut.expectedBytes, 57);
    assert.equal(manifestCut.receivedBytes, 20);
    assert.equal(manifestCut.container, p.cutD2);
    const lotCut = blocked.truncations.find((t: any) => t.source === 'lot');
    assert.equal(lotCut.serial, 'scenery');
    assert.equal(lotCut.receivedBytes, 30);
    assert.equal(lotCut.offset, payloadStart);
    assert.equal(lotCut.recordOffset, 9);
    out.reconcileTruncation = {
      summary: blocked.summary,
      blockedLedger: blocked.ledger.filter((r: any) => r.bucket === 'blocked')
        .map((r: any) => ({layer: r.layer, piece: r.piece, reason: r.blocker.reason, chain: r.blocker.chain})),
      truncations: blocked.truncations,
      digest: blocked.digest,
    };

    // ---- 篡改阶段凭据必须被拒 ----
    const badPath = join(dirs.bench, 'tampered.kst');
    const bad = Buffer.from(stageBytes);
    bad[12] ^= 0x01;
    await writeFile(badPath, bad);
    await assert.rejects(() => run('stage-open', [badPath]), /摘要不匹配/);

    console.log(JSON.stringify(out, null, 2));
    console.log('\n阶段凭据跨班验收通过：passed/changed/blocked 三类可区分，冲突与截断均定位到具体原件。');
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}

main().catch(error => {
  console.error(JSON.stringify({error: error instanceof Error ? error.message : String(error)}));
  process.exitCode = 1;
});
