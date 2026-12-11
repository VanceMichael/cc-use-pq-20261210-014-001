# 分层贴纸套件工作台

供馆校工作台验收一套虚构的分层贴纸。分装材料可以来自不同的批次，只有实际收到的原件和工作台版号匹配，再核对部件位置、上下层支撑与试贴时的动作，才可出具交接凭据。

使用 `npm run build` 编译，`npm test` 运行测试，`npm run acceptance` 复核一次从收件、拼装到凭据查阅的流程。编译后使用 `node dist/src/main.js help` 查看所有命令。功能使用合成图层和本地文件。

## 来件和工作台

`pack` 从描述文件生成层文件，`inspect` 可查版号、层次和部件。每层的描述包含 edition、layer 和 pieces。部件包含 id、x、y、width、height 和 under，第一层没有下方支撑件时 under 为 0。工作台说明含 edition、width、height 及分层 required，标明必须拼装的部件号。

到件清单的每项有 serial、claimedLayer、claimedEdition、file。`inventory` 区分正确到件、内容冲突、旧版和缺件。`pack-lot` 将原件按目录装箱，`lot` 对照目录和实际字节。目录完整但来件未收全时，已完成原件和截断原件的范围分别列出。

## 试贴和复检

`trial` 根据工作台、原件和试贴动作回查是否能拼装。试贴依次登记 index、participant、kind、layer、piece 和 fingerprint。kind 为 place、review 或 remove。试贴采用的原件应与本轮选择一致。部件撤下后重新安装，需要新的复检。`rework` 可查导致其他层暂时无法继续的上游缺件。

`issue` 仅签发已完成的试贴凭据。`verify` 独立打开并复算。用 `area` 查验这些部件的原始覆盖，用 `surface` 查看试贴成品的实际最上层，用 `pick` 查位置下的部件。用 `compare` 或 `review-change` 对比新旧版。每版的实际来件与试贴都独立保留。

独立复检时，记录核查的人、对应的试贴动作及层原件。用 `reinspect` 整理每件的独立复检结果。`send-show` 只放行已独立复检的展示材料，`receive-show` 可以按接收点打开交接件并核对结果。摘要校验用于发现来件变化。

## 阶段凭据与跨班复核

整箱分批到件时，首批原件可能只够完成一两处试贴。`stage BOARD ARRIVALS PARTICIPANT ACTIONS DESTINATION` 在其余材料未到时签发一份自包含的 **STG1 阶段凭据**：它只收录日志零拒绝、且最终停在 `review` 的完整 place+review 链（例如首批 A 层两件），并内嵌工作台说明、这些试贴实际采用的层原件字节与动作记录；尚未确认或与认证试贴无关的原件字节不会写入凭据。动作格式与 `trial`/`issue` 相同，重复提交同一原件得到逐字节相同的凭据，不产生额外试贴或审批记录。

`stage-open STAGE`（别名 `open-stage`、`stage-verify`、`stage-view`）在没有原目录、工作台说明和输入清单的新台上独立重开并复算，返回 `certified`（每件的收件号、原件指纹、几何、动作序号）、`blockers`（工作台指定但依据不齐的部件及沿 `under` 的支撑链）、`findings` 和凭据内原件的字节偏移。

接班人拿到阶段凭据和后来的文件后，用 `stage-reconcile STAGE ARRIVAL_OR_LOT [MORE ...]` 复核；每个参数可以是一份到件清单 JSON（与 `inventory` 清单同构，项含 serial、claimedLayer、claimedEdition、file）或一个 `pack-lot` 整箱，多个参数对应把同一组来件拆成的数次交付。返回的 `ledger` 对每件给出四种桶：

- `passed`：阶段确实通过、密封复算成立，且后来材料没有否定该件；未受补件影响的试贴 `redoRequired=false`，不需要学员重做。
- `changed`：后来同版原件证明该件的坐标、尺寸、支撑编号或存在性与阶段依据不同（含掉换的同号外观相同箱单），附 `before/after` 与 `change`，`redoRequired=true`。
- `blocked`：工作台要求但当前依据不齐，`blocker.chain` 给出“本件 → 缺失下层支撑”的链，`missingDocuments` 定位到具体原件。
- `ready`：完整依据已齐，下一班可继续新试贴；阶段复核只读，不代登记任何记录。

`conflicts` 把跨批次或批次内的同一收件号来源冲突、同层同版异件冲突归组，每份 `documents` 带 `SourceDocumentRef` 定位：清单路径+项序号+文件路径、阶段凭据内记录/载荷偏移、整箱目录记录与载荷偏移。`sourceProblems` 与 `truncations` 给出损坏/凭条不符和截断原件的期望/实得字节；整箱截断条目保留 `offset`、`recordOffset`、`state`（incomplete/bad-payload）。冲突只隔离对应收件号或层，同箱其他已有完整依据的部件仍为 `ready` 并可继续办理。报告整体带 `digest`，同一批输入重复复核结果稳定。

`npm run stage-acceptance` 会在临时目录重演“拆成数次交付、掉换一份清单、截断原件与整箱、无原目录重开、三类结论区分”的完整验收流程并断言结果。
