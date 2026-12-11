import { pathToFileURL } from 'node:url';
import { issueReceipt, reopenReceipt, review } from './archive/kit-receipt.js';
import {
  createStageCredential,
  describeStage,
  MAX_STAGE,
  openStageCredential,
  reconcileStage,
  STAGE_MAGIC,
  type LotScanContext,
} from './archive/stage-handover.js';
import { exportShow,openShow } from './archive/show-copy.js';
import { openLot,packLot,MAX_LOT } from './archive/delivery-lot.js';
import { collectVisible,inspectEditionChange } from './desk/edition-review.js';
import { reworkList } from './desk/diagnostics.js';
import { resolveInspections } from './desk/reinspection.js';
import { pickSurface,surveySurface } from './desk/surface.js';
import { assemblyPlan } from './desk/assembly.js';
import { attendance, compareEditions, sceneOf } from './desk/inspection.js';
import { acceptDeliveries, LAYERS, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope } from './desk/intake.js';
import { installResult, readJSON, readLocal } from './io.js';
import { openSheet, packSheet } from './sheet.js';

const USAGE = [
  'pack SHEET_JSON DESTINATION',
  'inspect SHEET',
  'inventory BOARD ARRIVALS',
  'trial BOARD ARRIVALS PARTICIPANT ACTIONS',
  'rework BOARD ARRIVALS PARTICIPANT ACTIONS',
  'issue BOARD ARRIVALS PARTICIPANT ACTIONS DESTINATION',
  'verify RECEIPT',
  'area RECEIPT X Y WIDTH HEIGHT',
  'compare BEFORE_RECEIPT AFTER_RECEIPT',
  'pack-lot ARRIVALS OUTPUT',
  'lot LOT',
  'surface RECEIPT X Y WIDTH HEIGHT',
  'pick RECEIPT X Y',
  'reinspect RECEIPT NOTES',
  'send-show INPUT_LIST OUTPUT',
  'receive-show FILE [STATION]',
  'review-change BEFORE_RECEIPT AFTER_RECEIPT CHECKPOINTS',
  'coverage RECEIPT REGIONS',
  'stage BOARD ARRIVALS PARTICIPANT ACTIONS DESTINATION',
  'stage-open STAGE',
  'stage-reconcile STAGE ARRIVAL_OR_LOT [MORE_ARRIVAL_OR_LOT ...]',
];

async function access(path: string) {
  const list = await readJSON(path);
  if (!Array.isArray(list) || !list.length || list.length>MAX_DELIVERIES) {
    throw new RangeError('到件清单无效');
  }
  const result: Envelope[] = [];
  let remaining = MAX_SOURCE_BYTES;
  for (const item of list) {
    const {serial, claimedLayer, claimedEdition, file} = item;
    if (typeof file!=='string' || !file) {
      throw new RangeError('到件清单缺少原始层文件路径');
    }
    const raw = await readLocal(file,remaining);
    remaining -= raw.length;
    result.push({serial,claimedLayer,claimedEdition,raw});
  }
  return result;
}

function count(args: string[], expected: number) {
  if (args.length!==expected) {
    throw new RangeError('命令参数数量无效');
  }
}

const LOT_MAGIC = Buffer.from('SKL1');

/**
 * 加载接班人后来收到的文件：每个参数可以是一份到件清单 JSON（项内含 file 路径，
 * 与 inventory/issue 的清单同构），也可以是一个 SKL1 整箱文件。多个参数对应
 * “同一组来件拆成数次交付”。每个信封都带上来源定位；整箱的截断/坏载荷条目
 * 作为 lot 扫描上下文交给阶段复核。
 */
async function loadLaterBatches(paths: string[]) {
  const envelopes: Envelope[] = [];
  const lots: LotScanContext[] = [];
  for (const path of paths) {
    const bytes = await readLocal(path, MAX_LOT);
    if (bytes.subarray(0, 4).equals(LOT_MAGIC)) {
      const scan = openLot(bytes);
      lots.push({ path, directoryFingerprint: scan.directory, entries: scan.entries });
      for (const envelope of scan.available) {
        const entry = scan.entries.find(row => row.serial === envelope.serial);
        envelopes.push({
          ...envelope,
          locator: {
            kind: 'lot',
            lot: path,
            container: path,
            ...(entry ? { offset: entry.offset, recordOffset: entry.recordOffset } : {}),
          },
        });
      }
      continue;
    }
    const list = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as unknown;
    if (!Array.isArray(list) || !list.length || list.length>MAX_DELIVERIES) {
      throw new RangeError('到件清单无效');
    }
    let remaining = MAX_SOURCE_BYTES;
    for (let itemIndex=0; itemIndex<list.length; itemIndex++) {
      const item = list[itemIndex] as {serial?:unknown; claimedLayer?:unknown; claimedEdition?:unknown; file?:unknown};
      const {serial, claimedLayer, claimedEdition, file} = item;
      if (typeof file!=='string' || !file || typeof serial!=='string'
          || typeof claimedLayer!=='string' || !LAYERS.includes(claimedLayer as Envelope['claimedLayer'])
          || typeof claimedEdition!=='number') {
        throw new RangeError('到件清单缺少完整的凭条或原始层文件路径');
      }
      const raw = await readLocal(file,remaining);
      remaining -= raw.length;
      envelopes.push({
        serial, claimedLayer: claimedLayer as Envelope['claimedLayer'], claimedEdition, raw,
        locator: {kind:'manifest', manifest:path, container:path, itemIndex, file},
      });
    }
  }
  return {envelopes,lots};
}

export async function dispatch(name: string | undefined, args: string[]) {
  if (name===undefined || name==='help' || name==='--help') {
    return {usage:USAGE};
  }
  if (name==='pack') {
    count(args,2);
    const raw = packSheet(await readJSON(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='inspect') {
    count(args,1);
    return openSheet(await readLocal(args[0]!,MAX_SOURCE_BYTES));
  }
  if (name==='inventory') {
    count(args,2);
    const board = await readJSON(args[0]!);
    const inbox = acceptDeliveries(await access(args[1]!),board.edition);
    return attendance(inbox,assemblyPlan(inbox,board));
  }
  if (name==='issue' || name==='trial' || name==='rework') {
    count(args,name==='issue'?5:4);
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const actions = await readJSON(args[3]!);
    if (name!=='issue') {
      const result=review(board,input,args[2]!,actions);
      return name==='trial'?result:reworkList(result.intake,result.plan,result.outcome);
    }
    const raw = issueReceipt(board,input,args[2]!,actions);
    await installResult(args[4]!,raw);
    return {bytes:raw.length};
  }
  if (name==='stage' || name==='stage-issue' || name==='issue-stage') {
    count(args,5);
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const actions = await readJSON(args[3]!);
    const issued = createStageCredential(board,input,args[2]!,actions);
    await installResult(args[4]!,issued.bytes);
    const opened = openStageCredential(issued.bytes);
    return {
      bytes:issued.bytes.length,
      credential:opened.credential,
      certified:opened.certified.map(row=>({layer:row.layer,piece:row.piece,serial:row.serial,fingerprint:row.fingerprint,
        placeIndex:row.placeIndex,reviewIndex:row.reviewIndex})),
      blockers:opened.blockers,
      excluded:issued.excluded.map(row=>({serial:row.serial,claimedLayer:row.claimedLayer,
        claimedEdition:row.claimedEdition,bytes:row.raw.length})),
    };
  }
  if (name==='stage-open' || name==='open-stage' || name==='stage-verify' || name==='verify-stage'
      || name==='stage-view' || name==='stage-reopen' || name==='reopen-stage' || name==='stage-inspect'
      || name==='open-handover' || name==='handover-open') {
    count(args,1);
    const opened = openStageCredential(await readLocal(args[0]!,MAX_STAGE));
    return describeStage(opened);
  }
  if (name==='stage-reconcile' || name==='stage-check' || name==='stage-resume'
      || name==='resume-stage' || name==='stage-report' || name==='handover-check'
      || name==='stage-ledger' || name==='stage-audit' || name==='stage-review'
      || name==='review-stage' || name==='stage-status') {
    if (args.length<1) {
      throw new RangeError('阶段复核需要阶段凭据路径');
    }
    const stageBytes = await readLocal(args[0]!,MAX_STAGE);
    const loaded = args.length>1 ? await loadLaterBatches(args.slice(1)) : {envelopes:[] as Envelope[],lots:[] as LotScanContext[]};
    return reconcileStage(stageBytes,loaded.envelopes,{lots:loaded.lots});
  }
  if (name==='handover') {
    count(args,5);
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const actions = await readJSON(args[3]!);
    const issued = createStageCredential(board,input,args[2]!,actions);
    await installResult(args[4]!,issued.bytes);
    return {bytes:issued.bytes.length,credential:openStageCredential(issued.bytes).credential};
  }
  if (name==='pack-lot') {
    count(args,2);
    const raw=packLot(await access(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='lot') {
    count(args,1);
    const scanned=openLot(await readLocal(args[0]!,MAX_LOT));
    return {directory:scanned.directory,expectedBytes:scanned.expectedBytes,entries:scanned.entries};
  }
  if (name==='reinspect') {
    count(args,2);
    const opened=reopenReceipt(await readLocal(args[0]!,1_200_000));
    return resolveInspections(opened.intake,opened.plan,opened.outcome,await readJSON(args[1]!));
  }
  if (name==='send-show') {
    count(args,2);
    const list=await readJSON(args[0]!);
    if (!Array.isArray(list) || list.length<1 || list.length>16) {
      throw new RangeError('展台交接清单无效');
    }
    let remaining=3*1024*1024;
    const items=[];
    for (const row of list) {
      const receipt=await readLocal(row.receipt,Math.min(1_200_000,remaining));
      const notes=await readJSON(row.notes);
      remaining-=receipt.length;
      items.push({station:row.station,receipt,notes});
    }
    const raw=exportShow(items);
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='receive-show') {
    if (args.length<1 || args.length>2) {
      throw new RangeError('展台交接读取需提供文件和可选接收点');
    }
    return openShow(await readLocal(args[0]!,3*1024*1024),args[1]);
  }
  if (name==='review-change') {
    count(args,3);
    const before=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const after=reopenReceipt(await readLocal(args[1]!,1_200_000));
    return inspectEditionChange(before,after,await readJSON(args[2]!));
  }
  if (name==='coverage') {
    count(args,2);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const areas=await readJSON(args[1]!);
    if (!Array.isArray(areas) || areas.length<1 || areas.length>80) {
      throw new RangeError('抽查区域必须在 1 到 80 项之间');
    }
    return collectVisible(areas.map(region=>surveySurface(receipt.plan,region)));
  }
  if (name==='surface' || name==='pick') {
    count(args,name==='surface'?5:3);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const [x,y,width,height]=args.slice(1).map(Number);
    return name==='pick'?pickSurface(receipt.plan,x!,y!):surveySurface(receipt.plan,{x:x!,y:y!,width:width!,height:height!});
  }
  if (name==='area' || name==='verify' || name==='compare') {
    count(args,name==='compare'?2:name==='verify'?1:5);
    const credentialBytes = await readLocal(args[0]!,Math.max(1_200_000,MAX_STAGE));
    if (name==='verify' && credentialBytes.subarray(0,4).equals(STAGE_MAGIC)) {
      return describeStage(openStageCredential(credentialBytes));
    }
    const first = reopenReceipt(credentialBytes);
    if (name==='verify') {
      return first;
    }
    if (name==='area') {
      if (!args.slice(1).every(value=>/^-?\d{1,5}$/.test(value))) {
        throw new RangeError('查验区域需要四个有效整数');
      }
      const [x,y,width,height] = args.slice(1).map(Number);
      return sceneOf(first.plan,{x:x!,y:y!,width:width!,height:height!});
    }
    const next = reopenReceipt(await readLocal(args[1]!,1_200_000));
    return compareEditions(first.plan,next.plan);
  }
  throw new RangeError('不识别的办理命令：'+name);
}

export async function main(argv: string[]) {
  try {
    process.stdout.write(JSON.stringify(await dispatch(argv[0],argv.slice(1)),null,2)+'\n');
    return 0;
  } catch (error) {
    process.stderr.write(JSON.stringify({error:error instanceof Error?error.message:String(error)})+'\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
