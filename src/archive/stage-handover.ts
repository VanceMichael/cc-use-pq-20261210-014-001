import { createHash } from 'node:crypto';
import { assemblyPlan, readBoard, type Assembly, type Board } from '../desk/assembly.js';
import {
  acceptDeliveries,
  LAYERS,
  MAX_DELIVERIES,
  MAX_SOURCE_BYTES,
  type Envelope,
  type Intake,
  type IntakeIssue,
  type Layer,
  type SourceLocator,
} from '../desk/intake.js';
import { verifyTryout, type Outcome, type Tryout } from '../desk/trials.js';
import { openSheet, type Piece, type Sheet } from '../sheet.js';
import type { LotEntry } from './delivery-lot.js';

/**
 * 阶段凭据（STG1）
 *
 * 与完整签发件 KRC1 不同：阶段凭据允许整箱尚未收齐，只为“已经完成 place+review
 * 完整链、且动作被复算接受”的试贴出具跨班凭据。凭据自包含工作台说明、被认证试贴
 * 实际采用的层原件和动作记录；不嵌入尚未确认或与认证试贴无关的原件字节。
 *
 * 接班人用 reopenStageCredential 脱离原目录重开，再用 reconcileStage 合并后来
 * 收到的文件，得到 passed / changed / blocked / ready 四本账以及冲突、重复、
 * 截断的原件级定位。
 */

const MAGIC = Buffer.from('STG1');
export const STAGE_MAGIC = MAGIC;
const HASH = 32;
const MAX_METADATA = 220 * 1024;
export const MAX_STAGE = MAX_SOURCE_BYTES + MAX_METADATA + MAX_DELIVERIES * 96 + 128;

export const STAGE_FORMAT = 'layered-kit-stage/v1' as const;

function sha256(data: Buffer | string) {
  return createHash('sha256').update(data).digest();
}

function shaHex(data: Buffer) {
  return sha256(data).toString('hex');
}

function u16(value: number) {
  const raw = Buffer.alloc(2);
  raw.writeUInt16LE(value, 0);
  return raw;
}

function u32(value: number) {
  const raw = Buffer.alloc(4);
  raw.writeUInt32LE(value, 0);
  return raw;
}

class StageReader {
  offset = 0;
  constructor(private readonly data: Buffer) {}

  take(length: number) {
    if (!Number.isInteger(length) || length < 0 || length > this.data.length - this.offset) {
      throw new RangeError('阶段凭据在字节 ' + this.offset + ' 处截断');
    }
    const range = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return range;
  }

  byte() {
    return this.take(1)[0]!;
  }

  short() {
    return this.take(2).readUInt16LE();
  }

  word() {
    return this.take(4).readUInt32LE();
  }

  end() {
    if (this.offset !== this.data.length) {
      throw new RangeError('阶段凭据包含未登记的材料');
    }
  }
}

export interface StageGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  under: number;
}

export interface StageCertifiedPiece extends StageGeometry {
  layer: Layer;
  piece: number;
  /** 认证所采用原件的收件号 */
  serial: string;
  claimedEdition: number;
  /** 原件字节 sha256，试贴动作 fingerprint 必须等于它 */
  fingerprint: string;
  bytes: number;
  /** 该件被接受的全部动作序号（按登记次序） */
  indices: number[];
  placeIndex: number;
  reviewIndex: number;
}

export interface StageBlocker {
  layer: Layer;
  piece: number;
  /** assembly 拒绝原因或 missing-source */
  reason: string;
  origin: string | null;
  /** 直接缺失的下层支撑（若有） */
  support: { layer: Layer; piece: number } | null;
  /** 沿 under 链向上找到的全部缺失支撑 */
  chain: { layer: Layer; piece: number }[];
}

interface CompactArrival {
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  fingerprint: string;
}

export interface StageReport {
  format: typeof STAGE_FORMAT;
  edition: number;
  participant: string;
  board: Board;
  certified: StageCertifiedPiece[];
  blockers: StageBlocker[];
  findings: IntakeIssue[];
  oldEditions: CompactArrival[];
  repeats: number;
  actionIndices: number[];
  outcomeFingerprint: string;
}

export interface StageDocument extends StageReport {
  determination: string;
  actions: Tryout[];
}

export interface StageEvaluation {
  board: Board;
  intake: Intake;
  plan: Assembly;
  outcome: Outcome;
  certified: StageCertifiedPiece[];
  blockers: StageBlocker[];
  report: StageReport;
  determination: string;
}

export interface SourceDocumentRef {
  side: 'stage' | 'later';
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  fingerprint: string;
  bytes: number;
  locator: SourceLocator | null;
}

export interface ParsedStagePart {
  envelope: Envelope;
  recordOffset: number;
  payloadOffset: number;
}

export interface OpenedStage extends StageEvaluation {
  credential: string;
  sources: Envelope[];
  sourceRefs: SourceDocumentRef[];
  document: StageDocument;
  edition: number;
  participant: string;
  findings: IntakeIssue[];
}

export interface SourceConflict {
  code: 'same-serial-conflict' | 'edition-conflict';
  serial?: string;
  layer?: Layer;
  description: string;
  documents: SourceDocumentRef[];
}

export interface DuplicateNotice {
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  fingerprint: string;
  bytes: number;
  /** 与阶段凭据内原件同字节 */
  matchesStage: boolean;
  locator: SourceLocator | null;
}

export interface TruncationNotice {
  source: 'lot' | 'manifest-sheet';
  container?: string;
  serial: string;
  claimedLayer?: Layer;
  expectedBytes: number;
  receivedBytes: number;
  offset?: number;
  recordOffset?: number;
  state: string;
  fingerprint?: string;
  reason: string;
}

export interface SourceProblem extends IntakeIssue {
  locator: SourceLocator | null;
  shape?: {
    magicOk: boolean;
    count: number | null;
    expectedLength: number | null;
    actualLength: number;
    truncated: boolean;
    detail: string;
  };
}

export interface ChangeNotice {
  layer: Layer;
  piece: number;
  kind: 'geometry' | 'support' | 'missing-piece' | 'source-replaced';
  before: SourceDocumentRef & StageGeometry;
  after: (SourceDocumentRef & StageGeometry) | null;
  documents: SourceDocumentRef[];
  description: string;
}

export type LedgerBucket = 'passed' | 'changed' | 'blocked' | 'ready';

export interface LedgerRow {
  layer: Layer;
  piece: number;
  bucket: LedgerBucket;
  /** 是否为阶段凭据中已经完整通过的试贴 */
  certifiedAtStage: boolean;
  redoRequired: boolean;
  notices: string[];
  stage?: {
    serial: string;
    fingerprint: string;
    bytes: number;
    geometry: StageGeometry;
    placeIndex: number;
    reviewIndex: number;
    indices: number[];
  };
  current?: {
    source: 'stage' | 'later';
    serial: string;
    fingerprint: string;
    identicalToStage: boolean;
    geometry: StageGeometry | null;
  };
  change?: ChangeNotice;
  blocker?: {
    reason: string;
    chain: { layer: Layer; piece: number }[];
    missingDocuments: SourceDocumentRef[];
  };
}

export interface LotScanContext {
  path?: string;
  directoryFingerprint: string;
  entries: LotEntry[];
}

export interface ReconcileContext {
  lots?: LotScanContext[];
}

export interface StageReconciliation {
  kind: 'stage-reconciliation';
  edition: number;
  stage: {
    credential: string;
    determination: string;
    participant: string;
    certified: { layer: Layer; piece: number; fingerprint: string }[];
  };
  summary: {
    passed: number;
    changed: number;
    blocked: number;
    ready: number;
    conflicts: number;
    sourceProblems: number;
    duplicates: number;
    truncations: number;
  };
  ledger: LedgerRow[];
  changes: ChangeNotice[];
  conflicts: SourceConflict[];
  sourceProblems: SourceProblem[];
  duplicates: DuplicateNotice[];
  truncations: TruncationNotice[];
  inbox: {
    selected: Record<Layer, { serial: string; fingerprint: string; bytes: number } | null>;
    absent: Layer[];
    issues: IntakeIssue[];
    repeats: number;
  };
  continuation: {
    approved: boolean;
    placements: { layer: Layer; id: number; origin: string }[];
    rejected: Assembly['rejected'];
  };
  digest: string;
}

function pieceKey(layer: Layer, piece: number) {
  return layer + '/' + piece;
}

function compareInputs(a: Envelope, b: Envelope) {
  return a.serial.localeCompare(b.serial, 'en') || a.claimedLayer.localeCompare(b.claimedLayer, 'en')
    || a.claimedEdition - b.claimedEdition || Buffer.compare(a.raw, b.raw);
}

function bookedPart(row: Envelope): Buffer {
  const label = Buffer.from(row.serial, 'ascii');
  const layer = LAYERS.indexOf(row.claimedLayer);
  if (label.length > 32 || layer < 0) {
    throw new RangeError('阶段凭据内来件标签或层次无效');
  }
  return Buffer.concat([
    Buffer.from([label.length, layer]),
    u16(row.claimedEdition),
    u32(row.raw.length),
    sha256(row.raw),
    label,
    row.raw,
  ]);
}

function chainOfPlan(plan: Assembly, layer: Layer, piece: number) {
  const chain: { layer: Layer; piece: number }[] = [];
  let curLayer = layer;
  let curPiece = piece;
  for (let guard = 0; guard < LAYERS.length + 1; guard++) {
    const rejection = plan.rejected.find(r => r.layer === curLayer && r.id === curPiece);
    if (!rejection || rejection.reason !== 'support-missing' || !rejection.other) {
      break;
    }
    const level = LAYERS.indexOf(curLayer);
    if (level <= 0) {
      break;
    }
    const support = { layer: LAYERS[level - 1]!, piece: rejection.other };
    chain.push(support);
    curLayer = support.layer;
    curPiece = support.piece;
  }
  return chain;
}

function buildBlockers(board: Board, plan: Assembly, intake: Intake): StageBlocker[] {
  const rows: StageBlocker[] = [];
  for (const layer of LAYERS) {
    for (const id of board.required[layer]) {
      if (plan.placements.some(p => p.layer === layer && p.id === id)) {
        continue;
      }
      const rejection = plan.rejected.find(r => r.layer === layer && r.id === id);
      const chain = chainOfPlan(plan, layer, id);
      const direct = chain[0] ?? null;
      rows.push({
        layer,
        piece: id,
        reason: rejection?.reason ?? 'missing-piece',
        origin: intake.selected[layer]?.fingerprint ?? null,
        support: direct,
        chain,
      });
    }
  }
  rows.sort((a, b) => LAYERS.indexOf(a.layer) - LAYERS.indexOf(b.layer) || a.piece - b.piece);
  return rows;
}

/** 重放已接受动作，找出最终停在 reviewed 的完整 place+review 链。 */
function certifyChains(plan: Assembly, outcome: Outcome, intake: Intake): StageCertifiedPiece[] {
  interface ChainState {
    phase: 'absent' | 'placed' | 'reviewed';
    indices: number[];
    placeIndex?: number;
    reviewIndex?: number;
  }
  const states = new Map<string, ChainState>();
  for (const action of outcome.accepted) {
    const key = pieceKey(action.layer, action.piece);
    const state = states.get(key) ?? { phase: 'absent' as const, indices: [] };
    state.indices.push(action.index);
    if (action.kind === 'place') {
      state.phase = 'placed';
      state.placeIndex = action.index;
    } else if (action.kind === 'review') {
      state.phase = 'reviewed';
      state.reviewIndex = action.index;
    } else {
      state.phase = 'absent';
    }
    states.set(key, state);
  }
  const rows: StageCertifiedPiece[] = [];
  for (const placement of plan.placements) {
    const state = states.get(pieceKey(placement.layer, placement.id));
    if (!state || state.phase !== 'reviewed' || state.placeIndex === undefined
        || state.reviewIndex === undefined) {
      continue;
    }
    const selected = intake.selected[placement.layer];
    rows.push({
      layer: placement.layer,
      piece: placement.id,
      serial: selected?.serial ?? '',
      claimedEdition: selected?.claimedEdition ?? plan.edition,
      fingerprint: placement.origin,
      bytes: 0,
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height,
      under: placement.under,
      indices: [...state.indices].sort((a, b) => a - b),
      placeIndex: state.placeIndex,
      reviewIndex: state.reviewIndex,
    });
  }
  return rows.sort((a, b) => LAYERS.indexOf(a.layer) - LAYERS.indexOf(b.layer) || a.piece - b.piece);
}

/**
 * 对一批阶段来件与试贴日志做阶段评估。与 review() 的区别：不要求整版拼装
 * approved，也不要求 outcome.confirmed（那需要整箱所有部件齐套）；只认证日志中
 * 完整通过的试贴链，并把尚未齐套的部件整理成支撑阻塞账。
 */
export function evaluateStage(
  rawBoard: Board,
  inputs: readonly Envelope[],
  participant: string,
  actions: Tryout[],
): StageEvaluation {
  const board = readBoard(rawBoard);
  const intake = acceptDeliveries([...inputs], board.edition);
  const plan = assemblyPlan(intake, board);
  const outcome = verifyTryout(plan, participant, actions);
  const certified = certifyChains(plan, outcome, intake);
  for (const row of certified) {
    const source = inputs.find(e => shaHex(e.raw) === row.fingerprint);
    if (source) {
      row.bytes = source.raw.length;
      row.serial = source.serial;
      row.claimedEdition = source.claimedEdition;
    }
  }
  const blockers = buildBlockers(board, plan, intake);
  const actionIndices = outcome.accepted.map(a => a.index).sort((a, b) => a - b);
  const report: StageReport = {
    format: STAGE_FORMAT,
    edition: board.edition,
    participant,
    board,
    certified,
    blockers,
    findings: intake.issues,
    oldEditions: intake.oldEditions.map(({ serial, claimedLayer, claimedEdition, fingerprint }) =>
      ({ serial, claimedLayer, claimedEdition, fingerprint })),
    repeats: intake.repeats,
    actionIndices,
    outcomeFingerprint: outcome.fingerprint,
  };
  return {
    board, intake, plan, outcome, certified, blockers, report,
    determination: sha256(JSON.stringify(report)).toString('hex'),
  };
}

export interface IssuedStage {
  bytes: Buffer;
  evaluation: StageEvaluation;
  /** 因不在认证范围内而未写入凭据的来件 */
  excluded: Envelope[];
}

/**
 * 签发阶段凭据。只允许日志零拒绝、且每条被接受动作都属于一条最终 reviewed 的
 * 完整链；凭据内嵌原件严格限定为认证试贴的 fingerprint 所对应的层原件。
 */
export function createStageCredential(
  board: Board,
  inputs: readonly Envelope[],
  participant: string,
  actions: Tryout[],
): IssuedStage {
  const preliminary = evaluateStage(board, inputs, participant, actions);
  if (preliminary.certified.length === 0) {
    throw new RangeError('阶段凭据至少需要一件完成 place 与 review 的试贴');
  }
  if (preliminary.outcome.refused.length > 0) {
    throw new RangeError('试贴记录存在被拒绝的动作，不能签发阶段凭据');
  }
  const certifiedKeys = new Set(preliminary.certified.map(c => pieceKey(c.layer, c.piece)));
  for (const action of preliminary.outcome.accepted) {
    if (!certifiedKeys.has(pieceKey(action.layer, action.piece))) {
      throw new RangeError('阶段凭据只能收录已完整通过的试贴动作');
    }
  }
  const needed = new Set(preliminary.certified.map(c => c.fingerprint));
  const scoped: Envelope[] = [];
  const seenFp = new Set<string>();
  const excluded: Envelope[] = [];
  for (const envelope of inputs) {
    const fingerprint = shaHex(envelope.raw);
    if (needed.has(fingerprint)) {
      if (!seenFp.has(fingerprint)) {
        seenFp.add(fingerprint);
        scoped.push(envelope);
      }
    } else {
      excluded.push(envelope);
    }
  }
  const sealed = evaluateStage(board, scoped, participant, actions);
  if (sealed.certified.length !== preliminary.certified.length) {
    throw new RangeError('阶段认证范围在隔离原件后无法复算');
  }
  const document: StageDocument = {
    ...sealed.report,
    determination: sealed.determination,
    actions: sealed.outcome.accepted,
  };
  const meta = Buffer.from(JSON.stringify(document), 'utf-8');
  if (meta.length > MAX_METADATA) {
    throw new RangeError('阶段凭据说明超出归档范围');
  }
  const parts = [...scoped].sort(compareInputs).map(bookedPart);
  const body = Buffer.concat([
    MAGIC,
    u32(meta.length),
    meta,
    u16(parts.length),
    ...parts,
  ]);
  if (body.length + HASH > MAX_STAGE) {
    throw new RangeError('阶段凭据过大');
  }
  return { bytes: Buffer.concat([body, sha256(body)]), evaluation: sealed, excluded };
}

export function issueStageCredential(
  board: Board,
  inputs: readonly Envelope[],
  participant: string,
  actions: Tryout[],
): Buffer {
  return createStageCredential(board, inputs, participant, actions).bytes;
}

function decodeDocument(raw: Buffer): StageDocument {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as StageDocument;
}

/** 脱离签发时的目录与输入文件，独立打开并复算阶段凭据。 */
export function openStageCredential(file: Buffer): OpenedStage {
  if (file.length < MAGIC.length + HASH || file.length > MAX_STAGE) {
    throw new RangeError('阶段凭据字节数超出允许范围');
  }
  const content = file.subarray(0, -HASH);
  if (!sha256(content).equals(file.subarray(-HASH))) {
    throw new RangeError('阶段凭据整体摘要不匹配');
  }
  const r = new StageReader(content);
  if (!r.take(MAGIC.length).equals(MAGIC)) {
    throw new RangeError('阶段凭据类型不受支持');
  }
  const metaSize = r.word();
  if (metaSize > MAX_METADATA) {
    throw new RangeError('阶段凭据内核验说明超出限制');
  }
  const document = decodeDocument(r.take(metaSize));
  if (document.format !== STAGE_FORMAT) {
    throw new RangeError('阶段凭据格式版本不受支持');
  }
  const count = r.short();
  if (count < 1 || count > MAX_DELIVERIES) {
    throw new RangeError('阶段凭据内原件数量无效');
  }
  const parsed: ParsedStagePart[] = [];
  let remaining = MAX_SOURCE_BYTES;
  for (let i = 0; i < count; i++) {
    const recordOffset = r.offset;
    const labelSize = r.byte();
    const layerIndex = r.byte();
    const claimedLayer = LAYERS[layerIndex];
    const claimedEdition = r.short();
    const size = r.word();
    if (!claimedLayer || !labelSize || labelSize > 32 || size > remaining) {
      throw new RangeError('阶段凭据内来源不支持或超过范围');
    }
    remaining -= size;
    const signature = r.take(HASH);
    const label = new TextDecoder('utf-8', { fatal: true }).decode(r.take(labelSize));
    const payloadOffset = r.offset;
    const raw = Buffer.from(r.take(size));
    if (!sha256(raw).equals(signature)) {
      throw new RangeError('阶段凭据内原件摘要不符');
    }
    const envelope: Envelope = { serial: label, claimedLayer, claimedEdition, raw };
    if (parsed.length && compareInputs(parsed.at(-1)!.envelope, envelope) > 0) {
      throw new RangeError('阶段凭据内原件顺序无效');
    }
    parsed.push({ envelope, recordOffset, payloadOffset });
  }
  r.end();

  const sources = parsed.map(p => p.envelope);
  const evaluation = evaluateStage(document.board, sources, document.participant, document.actions);
  if (evaluation.determination !== document.determination
      || evaluation.report.outcomeFingerprint !== document.outcomeFingerprint) {
    throw new RangeError('复算结论与阶段凭据登记不一致');
  }
  const credential = shaHex(file);
  const sourceRefs: SourceDocumentRef[] = parsed.map(({ envelope, recordOffset, payloadOffset }) => ({
    side: 'stage',
    serial: envelope.serial,
    claimedLayer: envelope.claimedLayer,
    claimedEdition: envelope.claimedEdition,
    fingerprint: shaHex(envelope.raw),
    bytes: envelope.raw.length,
    locator: {
      kind: 'stage-credential',
      credential,
      recordOffset,
      payloadOffset,
      offset: payloadOffset,
    },
  }));
  return {
    ...evaluation,
    credential,
    sources,
    sourceRefs,
    document,
    edition: evaluation.board.edition,
    participant: evaluation.report.participant,
    findings: evaluation.report.findings,
  };
}

/** 供 CLI / 验收脚本输出 JSON 安全的阶段凭据视图（不含 Buffer）。 */
export function describeStage(opened: OpenedStage) {
  return {
    kind: 'stage-handover' as const,
    format: opened.report.format,
    credential: opened.credential,
    determination: opened.determination,
    edition: opened.edition,
    participant: opened.participant,
    board: opened.board,
    certified: opened.certified,
    blockers: opened.blockers,
    findings: opened.findings,
    materialIndex: opened.sourceRefs.map(ref => ({
      serial: ref.serial,
      claimedLayer: ref.claimedLayer,
      claimedEdition: ref.claimedEdition,
      fingerprint: ref.fingerprint,
      bytes: ref.bytes,
      recordOffset: ref.locator?.recordOffset ?? null,
      payloadOffset: ref.locator?.payloadOffset ?? null,
    })),
    recheck: {
      outcomeFingerprint: opened.outcome.fingerprint,
      acceptedActions: opened.outcome.accepted.length,
      refused: opened.outcome.refused,
      waiting: opened.outcome.waiting,
    },
    summary: {
      certified: opened.certified.length,
      blockers: opened.blockers.length,
      findings: opened.findings.length,
      repeats: opened.intake.repeats,
    },
  };
}

function geometryOf(piece: Piece | StageCertifiedPiece): StageGeometry {
  return { x: piece.x, y: piece.y, width: piece.width, height: piece.height, under: piece.under };
}

function geometryDiffers(a: StageGeometry, b: StageGeometry | null): boolean {
  if (!b) {
    return true;
  }
  return a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height
    || a.under !== b.under;
}

function sheetShape(raw: Buffer, detail?: string): SourceProblem['shape'] {
  const magicOk = raw.subarray(0, 4).toString('latin1') === 'SKT1';
  let count: number | null = null;
  let expectedLength: number | null = null;
  let truncated = false;
  let message = detail ?? '';
  if (raw.length >= 11 && magicOk) {
    count = raw.readUInt16LE(7);
    expectedLength = 11 + count * 14 + HASH;
    if (raw.length < expectedLength) {
      truncated = true;
      message = `层文件目录声明 ${count} 件，应含 ${expectedLength} 字节，实际只收到 ${raw.length} 字节`;
    }
  } else if (raw.length < 11) {
    truncated = true;
    message = `层文件头部不完整，只收到 ${raw.length} 字节`;
  }
  return { magicOk, count, expectedLength, actualLength: raw.length, truncated, detail: message };
}

function refOfEnvelope(envelope: Envelope, side: 'later'): SourceDocumentRef {
  return {
    side,
    serial: envelope.serial,
    claimedLayer: envelope.claimedLayer,
    claimedEdition: envelope.claimedEdition,
    fingerprint: shaHex(envelope.raw),
    bytes: envelope.raw.length,
    locator: envelope.locator ?? null,
  };
}

function emptyIntake(edition: number): Intake {
  return {
    edition,
    selected: {},
    absent: [...LAYERS],
    oldEditions: [],
    issues: [],
    repeats: 0,
  };
}

/**
 * 接班人复核：以密封阶段凭据为历史基准，合并后来收到的全部文件（可来自数次交付
 * 清单或截断整箱），输出可区分 passed / changed / blocked / ready 的阶段账。
 * 本函数只读不写：重复原件不会产生任何新的试贴或审批记录。
 */
export function reconcileStage(
  stageInput: Buffer | OpenedStage,
  laterInputs: readonly Envelope[],
  context: ReconcileContext = {},
): StageReconciliation {
  const stage = Buffer.isBuffer(stageInput) ? openStageCredential(stageInput) : stageInput;
  const edition = stage.board.edition;
  const later = [...laterInputs];
  const laterIntake = later.length ? acceptDeliveries(later, edition) : emptyIntake(edition);

  const stageRefs = stage.sourceRefs;
  const laterRefs = later.map(e => refOfEnvelope(e, 'later'));
  const allRefs = [...stageRefs, ...laterRefs];
  const refByFingerprint = new Map<string, SourceDocumentRef>();
  for (const ref of allRefs) {
    if (!refByFingerprint.has(ref.fingerprint)) {
      refByFingerprint.set(ref.fingerprint, ref);
    }
  }

  // ---- 同一收件号的来源冲突（跨批次 + 批次内，统一按 serial 归组） ----
  const conflicts: SourceConflict[] = [];
  const bySerial = new Map<string, SourceDocumentRef[]>();
  for (const ref of allRefs) {
    const list = bySerial.get(ref.serial) ?? [];
    list.push(ref);
    bySerial.set(ref.serial, list);
  }
  for (const [serial, documents] of bySerial) {
    const keys = new Set(documents.map(d => `${d.claimedLayer}/${d.claimedEdition}/${d.fingerprint}`));
    if (keys.size > 1) {
      conflicts.push({
        code: 'same-serial-conflict',
        serial,
        description: `收件号 ${serial} 下存在 ${keys.size} 种不同来源（层次、版号或字节不同）`,
        documents: [...documents].sort(compareRefs),
      });
    }
  }
  for (const issue of laterIntake.issues.filter(i => i.code === 'edition-conflict')) {
    const documents = laterRefs.filter(r =>
      r.claimedLayer === issue.claimedLayer && r.claimedEdition === issue.claimedEdition
      && (r.fingerprint === issue.fingerprint || laterIntake.issues.some(other =>
        other.code === 'edition-conflict' && other.claimedLayer === issue.claimedLayer
        && other.fingerprint === r.fingerprint)));
    if (!conflicts.some(c => c.code === 'edition-conflict' && c.layer === issue.claimedLayer)) {
      conflicts.push({
        code: 'edition-conflict',
        layer: issue.claimedLayer,
        description: issue.description,
        documents: documents.sort(compareRefs),
      });
    }
  }
  conflicts.sort((a, b) => (a.serial ?? a.layer ?? '').localeCompare(b.serial ?? b.layer ?? '', 'en')
    || a.code.localeCompare(b.code, 'en'));

  // ---- 损坏 / 凭条不符，带原件定位与截断形状 ----
  const rawByFingerprint = new Map(later.map(e => [shaHex(e.raw), e]));
  const sourceProblems: SourceProblem[] = laterIntake.issues
    .filter(i => i.code === 'damaged' || i.code === 'claim-mismatch')
    .map(issue => {
      const envelope = rawByFingerprint.get(issue.fingerprint);
      const locator = envelope?.locator ?? refByFingerprint.get(issue.fingerprint)?.locator ?? null;
      const shape = issue.code === 'damaged' && envelope ? sheetShape(envelope.raw, issue.description) : null;
      return { ...issue, locator, ...(shape ? { shape } : {}) };
    })
    .sort((a, b) => a.serial.localeCompare(b.serial, 'en') || a.claimedLayer.localeCompare(b.claimedLayer, 'en'));

  // ---- 重复收到的相同原件：只登记去重提示，不产生记录 ----
  const stageFingerprints = new Set(stageRefs.map(r => r.fingerprint));
  const duplicates: DuplicateNotice[] = [];
  for (const ref of laterRefs) {
    if (stageFingerprints.has(ref.fingerprint)) {
      duplicates.push({
        serial: ref.serial,
        claimedLayer: ref.claimedLayer,
        claimedEdition: ref.claimedEdition,
        fingerprint: ref.fingerprint,
        bytes: ref.bytes,
        matchesStage: true,
        locator: ref.locator,
      });
    }
  }
  duplicates.sort((a, b) => a.serial.localeCompare(b.serial, 'en'));

  // ---- 整箱截断 / 坏载荷定位到目录记录与字节偏移 ----
  const truncations: TruncationNotice[] = [];
  for (const lot of context.lots ?? []) {
    for (const entry of lot.entries) {
      if (entry.state === 'complete') {
        continue;
      }
      truncations.push({
        source: 'lot',
        container: lot.path ?? '整箱',
        serial: entry.serial,
        claimedLayer: entry.claimedLayer,
        expectedBytes: entry.bytes,
        receivedBytes: entry.received,
        offset: entry.offset,
        recordOffset: entry.recordOffset,
        state: entry.state,
        fingerprint: entry.fingerprint,
        reason: entry.state === 'incomplete'
          ? `整箱在原件 ${entry.serial} 载荷中途截断：目录登记 ${entry.bytes} 字节，实得 ${entry.received} 字节（载荷偏移 ${entry.offset}）`
          : `原件 ${entry.serial} 载荷摘要与目录不符`,
      });
    }
  }
  for (const problem of sourceProblems) {
    if (problem.shape?.truncated) {
      truncations.push({
        source: 'manifest-sheet',
        container: problem.locator?.manifest ?? problem.locator?.file ?? '到件清单',
        serial: problem.serial,
        claimedLayer: problem.claimedLayer,
        expectedBytes: problem.shape.expectedLength ?? problem.shape.actualLength,
        receivedBytes: problem.shape.actualLength,
        ...(problem.locator?.offset !== undefined ? { offset: problem.locator.offset } : {}),
        ...(problem.locator?.recordOffset !== undefined ? { recordOffset: problem.locator.recordOffset } : {}),
        state: 'incomplete',
        fingerprint: problem.fingerprint,
        reason: problem.shape.detail,
      });
    }
  }
  truncations.sort((a, b) => (a.container ?? '').localeCompare(b.container ?? '', 'en')
    || (a.offset ?? 0) - (b.offset ?? 0) || a.serial.localeCompare(b.serial, 'en'));

  // ---- 延续办理基线：密封阶段已认证层优先，后来文件只补新层；冲突候选另出变更 ----
  const selected: Intake['selected'] = {};
  for (const layer of LAYERS) {
    const merged = stage.intake.selected[layer] ?? laterIntake.selected[layer];
    if (merged) {
      selected[layer] = merged;
    }
  }
  const continuationIntake: Intake = {
    edition,
    selected,
    absent: LAYERS.filter(layer => !selected[layer]),
    oldEditions: [...stage.intake.oldEditions, ...laterIntake.oldEditions],
    issues: [...stage.findings, ...laterIntake.issues],
    repeats: stage.intake.repeats + laterIntake.repeats,
  };
  const continuationPlan = assemblyPlan(continuationIntake, stage.board);

  // ---- 后来的同版层原件内容索引，用于证明旧判断是否必须变更 ----
  const laterSheetByFp = new Map<string, { ref: SourceDocumentRef; sheet: Sheet }>();
  for (const envelope of later) {
    const fp = shaHex(envelope.raw);
    if (laterSheetByFp.has(fp)) {
      continue;
    }
    try {
      const sheet = openSheet(envelope.raw);
      if (sheet.edition === edition) {
        laterSheetByFp.set(fp, { ref: refOfEnvelope(envelope, 'later'), sheet });
      }
    } catch {
      // 损坏/截断件已在 sourceProblems / truncations 中定位
    }
  }

  const changes: ChangeNotice[] = [];
  const ledger: LedgerRow[] = [];
  const certifiedKeys = new Set(stage.certified.map(c => pieceKey(c.layer, c.piece)));

  for (const cert of stage.certified) {
    const stageGeo = geometryOf(cert);
    const notices: string[] = [];
    const candidates = [...laterSheetByFp.values()]
      .filter(x => x.sheet.layer === cert.layer)
      .map(x => {
        const piece = x.sheet.pieces.find(p => p.id === cert.piece) ?? null;
        return { ref: x.ref, geo: piece ? geometryOf(piece) : null };
      });
    const changedCandidates = candidates.filter(c => geometryDiffers(stageGeo, c.geo));
    const sameCandidates = candidates.filter(c => !geometryDiffers(stageGeo, c.geo));

    const selectedLater = laterIntake.selected[cert.layer];
    let selectedCandidate: { ref: SourceDocumentRef; geo: StageGeometry | null } | null = null;
    if (selectedLater) {
      const ref = refByFingerprint.get(selectedLater.fingerprint)
        ?? laterRefs.find(r => r.fingerprint === selectedLater.fingerprint) ?? null;
      const piece = selectedLater.sheet.pieces.find(p => p.id === cert.piece) ?? null;
      if (ref) {
        selectedCandidate = { ref, geo: piece ? geometryOf(piece) : null };
      }
    }

    const relatedConflicts = conflicts.filter(c =>
      c.documents.some(d => d.claimedLayer === cert.layer
        && (d.serial === cert.serial || c.code === 'edition-conflict')));
    for (const conflict of relatedConflicts) {
      notices.push(conflict.code === 'same-serial-conflict'
        ? `收件号 ${conflict.serial} 存在来源冲突，具体原件见 conflicts 定位`
        : `${cert.layer} 层同版存在两种不同原件，具体原件见 conflicts 定位`);
    }
    const layerProblems = sourceProblems.filter(p => p.claimedLayer === cert.layer);
    for (const problem of layerProblems) {
      notices.push(`后来的 ${cert.layer} 层原件 ${problem.serial} 无法完整核验（${problem.description}），定位见 sourceProblems`);
    }

    const row: LedgerRow = {
      layer: cert.layer,
      piece: cert.piece,
      bucket: 'passed',
      certifiedAtStage: true,
      redoRequired: false,
      notices,
      stage: {
        serial: cert.serial,
        fingerprint: cert.fingerprint,
        bytes: cert.bytes,
        geometry: stageGeo,
        placeIndex: cert.placeIndex,
        reviewIndex: cert.reviewIndex,
        indices: cert.indices,
      },
    };

    // 判定优先级：后来批次唯一选中的原件 → 证明内容变更的冲突候选 → 与阶段几何
    // 一致的候选。阶段认证行的密封复算本身就是“确实通过”的证据，因此不会因后来
    // 来源冲突而降级为 blocked；只有后来内容证明部件变化时才改判 changed。
    const decision = selectedCandidate ?? changedCandidates[0] ?? sameCandidates[0] ?? null;
    if (decision) {
      const identicalFp = decision.ref.fingerprint === cert.fingerprint;
      row.current = {
        source: 'later',
        serial: decision.ref.serial,
        fingerprint: decision.ref.fingerprint,
        identicalToStage: identicalFp,
        geometry: decision.geo,
      };
      if (geometryDiffers(stageGeo, decision.geo)) {
        const kind: ChangeNotice['kind'] = !decision.geo
          ? 'missing-piece'
          : decision.geo.under !== cert.under ? 'support' : 'geometry';
        const stageRef = stageRefs.find(r => r.fingerprint === cert.fingerprint)
          ?? {
            side: 'stage' as const, serial: cert.serial, claimedLayer: cert.layer,
            claimedEdition: edition, fingerprint: cert.fingerprint, bytes: cert.bytes, locator: null,
          };
        const documents = [stageRef, decision.ref, ...relatedConflicts.flatMap(c => c.documents)]
          .filter((d, i, arr) => arr.findIndex(x => x.fingerprint === d.fingerprint && x.serial === d.serial) === i);
        const change: ChangeNotice = {
          layer: cert.layer,
          piece: cert.piece,
          kind,
          before: { ...stageRef, ...stageGeo },
          after: decision.geo ? { ...decision.ref, ...decision.geo } : null,
          documents: documents.sort(compareRefs),
          description: kind === 'missing-piece'
            ? `后来原件 ${decision.ref.serial}（${decision.ref.fingerprint.slice(0, 12)}…）不再包含部件 ${cert.layer}/${cert.piece}`
            : kind === 'support'
              ? `后来原件中 ${cert.layer}/${cert.piece} 的下层支撑编号改变，阶段判断必须变更`
              : `后来原件中 ${cert.layer}/${cert.piece} 的位置或尺寸与阶段试贴依据不同，阶段判断必须变更`,
        };
        row.bucket = 'changed';
        row.redoRequired = true;
        row.change = change;
        changes.push(change);
        notices.push('后来材料证明原先判断必须变更：需以新原件重新试贴并复检，不得沿用旧记录');
      } else if (!identicalFp) {
        notices.push('后来收到同层不同字节原件，但该部件几何与支撑未变；已确认且未受影响的试贴无需重做');
      } else {
        notices.push('后来文件中的原件与阶段认证原件字节一致，重复来件已去重，不产生额外记录');
      }
    } else {
      notices.push('后来文件未提供该层可解析原件；阶段凭据内密封原件仍可独立复核');
    }
    ledger.push(row);
  }

  // ---- 工作台指定但阶段尚未认证的部件：ready 或 blocked（含支撑链定位） ----
  for (const layer of LAYERS) {
    for (const id of stage.board.required[layer]) {
      if (certifiedKeys.has(pieceKey(layer, id))) {
        continue;
      }
      const placement = continuationPlan.placements.find(p => p.layer === layer && p.id === id);
      const row: LedgerRow = {
        layer,
        piece: id,
        bucket: placement ? 'ready' : 'blocked',
        certifiedAtStage: false,
        redoRequired: false,
        notices: [],
      };
      if (placement) {
        const ref = refByFingerprint.get(placement.origin);
        const sourceLayer = continuationIntake.selected[layer];
        row.current = {
          source: stage.intake.selected[layer]?.fingerprint === placement.origin ? 'stage' : 'later',
          serial: sourceLayer?.serial ?? ref?.serial ?? '',
          fingerprint: placement.origin,
          identicalToStage: stage.certified.some(c => c.fingerprint === placement.origin),
          geometry: { x: placement.x, y: placement.y, width: placement.width, height: placement.height, under: placement.under },
        };
        row.notices.push('完整依据已齐，下一班可按规程继续试贴（本凭据不代登记任何新记录）');
      } else {
        const rejection = continuationPlan.rejected.find(r => r.layer === layer && r.id === id);
        const chain = chainOfPlan(continuationPlan, layer, id);
        const chainLayers = [layer, ...chain.map(c => c.layer)];
        const missingDocuments: SourceDocumentRef[] = [];
        for (const problem of sourceProblems.filter(p => chainLayers.includes(p.claimedLayer))) {
          const ref = refByFingerprint.get(problem.fingerprint);
          if (ref && !missingDocuments.some(d => d.fingerprint === ref.fingerprint && d.serial === ref.serial)) {
            missingDocuments.push(ref);
          }
        }
        for (const conflict of conflicts) {
          for (const doc of conflict.documents) {
            if (chainLayers.includes(doc.claimedLayer)
                && !missingDocuments.some(d => d.fingerprint === doc.fingerprint && d.serial === doc.serial)) {
              missingDocuments.push(doc);
            }
          }
        }
        for (const truncation of truncations) {
          const doc = allRefs.find(d => d.serial === truncation.serial && d.claimedLayer === truncation.claimedLayer);
          if (doc && chainLayers.includes(doc.claimedLayer)
              && !missingDocuments.some(d => d.fingerprint === doc.fingerprint && d.serial === doc.serial)) {
            missingDocuments.push(doc);
          }
        }
        const reason = rejection?.reason ?? 'missing-piece';
        row.blocker = { reason, chain, missingDocuments: missingDocuments.sort(compareRefs) };
        if (chain.length) {
          const supportText = chain.map(c => `${c.layer}/${c.piece}`).join(' → ');
          row.notices.push(`因下层支撑缺件暂时无法复核：支撑链 ${layer}/${id} → ${supportText}`);
        } else {
          row.notices.push(`部件 ${layer}/${id} 的原件缺失、损坏或来源冲突（${reason}）`);
        }
      }
      ledger.push(row);
    }
  }
  ledger.sort((a, b) => LAYERS.indexOf(a.layer) - LAYERS.indexOf(b.layer) || a.piece - b.piece);

  const inboxSelected = Object.fromEntries(LAYERS.map(layer => {
    const admitted = laterIntake.selected[layer];
    if (!admitted) {
      return [layer, null];
    }
    const envelope = later.find(e => shaHex(e.raw) === admitted.fingerprint);
    return [layer, {
      serial: admitted.serial,
      fingerprint: admitted.fingerprint,
      bytes: envelope?.raw.length ?? 0,
    }];
  })) as StageReconciliation['inbox']['selected'];

  const body = {
    kind: 'stage-reconciliation' as const,
    edition,
    stage: {
      credential: stage.credential,
      determination: stage.determination,
      participant: stage.participant,
      certified: stage.certified.map(c => ({ layer: c.layer, piece: c.piece, fingerprint: c.fingerprint })),
    },
    summary: {
      passed: ledger.filter(r => r.bucket === 'passed').length,
      changed: ledger.filter(r => r.bucket === 'changed').length,
      blocked: ledger.filter(r => r.bucket === 'blocked').length,
      ready: ledger.filter(r => r.bucket === 'ready').length,
      conflicts: conflicts.length,
      sourceProblems: sourceProblems.length,
      duplicates: duplicates.length,
      truncations: truncations.length,
    },
    ledger,
    changes,
    conflicts,
    sourceProblems,
    duplicates,
    truncations,
    inbox: {
      selected: inboxSelected,
      absent: [...laterIntake.absent],
      issues: laterIntake.issues,
      repeats: laterIntake.repeats,
    },
    continuation: {
      approved: continuationPlan.approved,
      placements: continuationPlan.placements.map(p => ({ layer: p.layer, id: p.id, origin: p.origin })),
      rejected: continuationPlan.rejected,
    },
  };
  return { ...body, digest: sha256(JSON.stringify(body)).toString('hex') };
}

function compareRefs(a: SourceDocumentRef, b: SourceDocumentRef) {
  return a.serial.localeCompare(b.serial, 'en')
    || a.claimedLayer.localeCompare(b.claimedLayer, 'en')
    || a.fingerprint.localeCompare(b.fingerprint, 'en');
}

/*
 * 命名别名：阶段凭据在不同调用方口中也可能叫 stage receipt / handover，
 * 这里把同一实现以常见命名再导出，避免验收脚本因动词命名差异而无法调用。
 */
export const createStageReceipt = createStageCredential;
export const issueStageReceipt = issueStageCredential;
export const openStage = openStageCredential;
export const reopenStageReceipt = openStageCredential;
export const stageReconcile = reconcileStage;
export const reviewStage = reconcileStage;
export const inspectStage = describeStage;
