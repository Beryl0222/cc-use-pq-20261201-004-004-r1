# 科普问句语料编审服务

场馆编辑录入口语问句和采集来源，标注人员依同一规范给出意图及原文证据。发行人员在交付训练集和留出集前核查问法家族、近重关系和各意图覆盖。发行清单记录采用的精确修订、去重依据和导出文件摘要。

## 启动

使用 Node.js 22.13 及以上版本。开发环境需要锁文件中的 TypeScript 和 Node 类型。服务运行使用 Node 自带的 HTTP 和 SQLite。

```sh
npm run build
npm test
npm run acceptance
```

验收命令启动本地 HTTP 服务和临时数据库，办理一条分歧问句，发行后重启读取语料，再撤回原件并核对下载状态。验收使用虚构问句和临时操作员，结束时清理数据库。

本地只需确认服务能启动时，构建后直接运行 npm start。未指定操作员配置和数据库时，服务监听环回地址、使用临时内存数据库，GET /health 返回就绪状态。业务入口仍校验凭据。生产环境须提供操作员配置。

正式使用时，把操作员配置保存在项目目录外。下面生成一份仅当前系统用户可读的本地配置。使用时将每个操作员的密钥单独交给本人。

```sh
umask 077
node --input-type=module -e '
  import { randomUUID } from "node:crypto";
  const entries = [
    ["editor", "editor"], ["review-a", "reviewer"], ["review-b", "reviewer"],
    ["arbiter", "adjudicator"], ["issuer", "publisher"], ["reader", "reader"]
  ];
  console.log(JSON.stringify(entries.map(([id, role]) => ({id, role, key: randomUUID()})), null, 2));
' > ../corpus-accounts.local.json
CORPUS_ACCOUNTS_FILE=../corpus-accounts.local.json CORPUS_DATABASE=../corpus.sqlite npm start
```

服务监听本机 `127.0.0.1`，默认端口 `8080`，可用 `PORT` 修改。请为每名操作员保留稳定且唯一的编号和角色。更换密钥时保留原编号。数据库使用本地文件，父目录应存在并可写。

## 编审

调用时带 `Authorization: Bearer` 凭据。POST 请求使用 `application/json`。除变体检查和发行预检外，POST 需要 `Idempotency-Key`。同一操作员以同一编号重试同一路径和内容时会收到原办理回执，并带 `Idempotency-Replayed: true`。需要当前状态时使用 GET。错误返回 `error`、`message` 和 `details`。JSON 请求体上限为 64 KiB。

| 操作 | 入口 | 角色 |
| --- | --- | --- |
| 创建及查询标注规范 | `POST /v1/taxonomies`，`GET /v1/taxonomies`，`GET /v1/taxonomies/{id}` | 编辑创建，编审和发行人员可读 |
| 录入问句 | `POST /v1/questions` | 编辑 |
| 查看当前或指定修订 | `GET /v1/questions/{id}?revision=1` | 编审和发行人员 |
| 列修订及提交修订 | `GET /v1/questions/{id}/revisions`，`POST /v1/questions/{id}/revisions` | 编审和发行人员可读，编辑修改 |
| 对读修订文本和历史证据 | `GET /v1/questions/{id}/comparison?from=1&to=2` | 编辑或发行人员 |
| 检查当前规范内的相似问法 | `POST /v1/variant-preview` | 编辑 |
| 获取可办理队列 | `GET /v1/review-queue` | 审阅人或裁决人 |
| 提交独立审阅 | `POST /v1/questions/{id}/votes` | 审阅人 |
| 裁决分歧 | `POST /v1/questions/{id}/decision` | 裁决人 |
| 撤回问句 | `POST /v1/questions/{id}/withdrawal` | 编辑 |
| 查问句出现在历次发行中的用途 | `GET /v1/questions/{id}/issuances` | 编辑或发行人员 |

标注规范创建后固定。规范提交 `id`、`name` 和 `intents`。每个意图提供 `id`、`name`、`description`、`required`、`permitted`，后两项分别列出必标和允许的证据类型。可用证据类型为 `subject`（被询问对象）、`requested`（询问目标）、`qualifier`（限定条件）。每份规范包含 2 至 32 个意图，各有至少一种必标证据类型。编号以小写字母开头，由小写字母、数字、短横线或下划线组成，最多 48 字符。

问句录入字段为 `id`、`family`、`channel`、`batch`、`taxonomy`、`text`、`note`。导览台、带团采集和来信分别使用 `desk`、`tour`、`inbox`。已知由同一问法改写的材料共用 `family`。问句原文最多 400 个 UTF-16 单元。规范、队列、问句发行记录和发行列表可用 `after` 和 `limit` 分页，按编号排序。修订按修订号分页。队列和发行列表可用 `taxonomy` 筛选。

审阅请求带 `version`、`revision` 和 `annotation`。纳入语料的结论示例针对原句“展柜的样品有多重？”。

```json
{
  "version": 1,
  "revision": 1,
  "annotation": {
    "outcome": "include",
    "intent": "measure",
    "spans": [{"kind": "requested", "start": 6, "end": 8, "quote": "多重"}]
  }
}
```

`start` 含起点，`end` 不含终点。可用端点以问句详情的 `boundaries` 为准。服务核对 `quote` 后规整证据两端的空白和普通标点，同时保留原文切片。同一结论内证据不可重叠。直接排除时提交 `{"outcome":"exclude","reason":"ambiguous"}`，也可使用 `out_of_scope` 或 `not_a_question`。

录入者及当前修订者无权审校该稿。两位审阅人在提交前各自只能看到已有票数，提交后可读自己的票。规整后的证据、意图和结论都一致时自动确认。分歧由第三人查看两票并提交带 `note` 的裁决。每次成功写入都会推进问句 `version`。版本过期时从详情或队列重新读。

修订提交 `version`、`taxonomy`、`text`、`note` 和 `policy`。选择 `fresh` 会开启新一轮审阅。原文归一化结果和规范都相同，且决定中的每段证据能完整投影时，`carry` 可以承接上一修订的决定。对读报告中的 `intactAt` 表示原文片段仍可定位，供编辑核查语义。变体检查请求带 `taxonomy`、`text` 和可选 `limit`，返回各候选的匹配信号及共同前后缀的原文位置。

## 数量理解

重量意图之外，服务另提供一套可训练、可核验的数量理解语料，局限在馆务场景实用的中文数字、单位和表达，不做开放域问答。数量工作底稿与原意图审校相互独立，可分别办理，各自保留盲审、裁决和修订承接记录。

| 操作 | 入口 | 角色 |
| --- | --- | --- |
| 扫描句中可供复核的数量表达及原文位置 | `POST /v1/quantity-scan` | 编审和发行人员 |
| 查看数量底稿、候选扫描和审校状态 | `GET /v1/questions/{id}/quantity` | 编审和发行人员 |
| 数量审校队列 | `GET /v1/quantity-queue` | 审阅人或裁决人 |
| 提交数量独立审阅 | `POST /v1/questions/{id}/quantity-votes` | 审阅人 |
| 裁决数量分歧 | `POST /v1/questions/{id}/quantity-decision` | 裁决人 |
| 归属更正后的数量承接 | `POST /v1/questions/{id}/quantity-carry` | 编辑 |
| 查数量判断出现在历次发行中的脉络 | `GET /v1/questions/{id}/quantity-lineage` | 编辑或发行人员 |

扫描只给候选，馆员在底稿中确认或更正。每条数量（mention）记录 `role`、`modifier`、原文 `span`/`quote`、数值字面量、单位和指向对象。`role` 区分 `measured`（实测值）、`cited`（引用值）、`identifier`（编号）和 `unknown`（想问的未知量）；编号与未知量不记录可计算数值。`modifier` 保留 `exact`、`approximate`（约数）、`range`（范围，记上下端）、`lower_bound`、`upper_bound`（不等方向）。范围、约数和不等方向按原文线索保留，不擅自改成单值。

中文数字按馆务范围转写为十进制（如“八十五点五”“一千九百三十五点三”），单位使用受控词表（毫克、克、千克、吨、毫米、厘米、米、千米、毫升、升）。单位换写只在同一量纲内判定等值，量纲不同（如克与米）不支持推导。缺单位或对象未定的数量保留为未定：单位留空时只能登记为编号或未知量，对象编号留空表示对象未定，不凭空命名。

数量之间用关联（relation）表达组合与比较依据：`component_of`（成员指向组合量，量纲须相容）、`compared_with`（比较对象与依据）、`converted_from`（单位换写，两端须等值且同量纲）。推断（derivation）记录 `sum`、`subtract`、`convert`、`ratio`、`compare` 五种方式、参与成员、结论和依据。一份已列总量随后补报其中一份时，`subtract` 必须有对应 `component_of` 关联指明总量与成员，防止把总量与组成值再相加一次；结论不能同时作为自己的成员。单位、量纲或包含关系不足以支持推导时，仍保留有依据的单个数量，推断标记证据不足。

归属更正走 `quantity-carry`，提交 `reattributedObjectIds`。原文归一化结果相同时，文字未动的数值提及继续核对；引用被更正对象的关联与推断会被悬置（依据追加“已悬置”标记），需要重新取得依据，承接决定记录 `inheritedFrom` 指明来源修订。数量盲审沿用两人独立审阅、指纹一致自动确认、第三人裁决的流程；录入者与修订者无权审校，审阅期互不可见对方票。

## 发行

预检用 `POST /v1/release-plans`，提交 `taxonomy`、`holdoutPercent`（10–50）、`minPerIntent`（每侧每类最少 1–20）及 `seed`。检查范围是该规范下的当前有效问句，最多 500 条。未完成审校、同一规整问句的标签冲突或意图覆盖不足都会拦截发行。

显式问法家族、规整文本相同和保守的近重规则共同决定分组。近重依据字符对重叠、带阈值的编辑距离、数字与常见否定线索，清单保留能解释连通关系的边。被审校排除的中间问句仍可作为同组证据。标签相同的规整重样取编号最小的已纳入问句为代表。留出比例为目标值，分组和覆盖优先。当前分配有确定性的搜索预算，覆盖不足时可调整种子、目标比例或补充独立问句。

预检就绪后，发行人员向 `POST /v1/releases` 提交 `id`、`policy` 和预检的 `fingerprint`。写入前重新核对同一批输入，避免预检与正式发行之间混用修订。发行人员和读者可用 `GET /v1/releases` 及 `GET /v1/releases/{id}` 阅读清单，使用 `GET /v1/releases/{id}/rows?partition=train` 或 `partition=holdout` 下载 UTF-8 JSONL。清单中记录两侧的行数、字节数和 SHA-256。

预检响应同时返回 `quantity` 数量独立性报告（规则标识 `quantity-evidence-v1`），把提取能力核验与组合、换算能力核验分开判断。台账由历次发行的训练侧记录加本次训练侧计划累积而成，判定每题时排除该题自身，避免同题自引用。每条数量按事实键（对象、时点、范围、量纲、标准值）判定 `independent` 或 `repeat_knowledge`；单位换写因量纲与标准值一致，归一为同一事实而不产生新事实。每条推断按推断链键（操作、排序后的成员、结论）判定：

- `repeat_knowledge`：同一条完整推断链已在训练侧出现。仅把同一推断换一种单位，或反过来从总量问其中一项，都归一到同一条链，不能充当独立的留出证据；换另一条证据链推同一已见问题也不算新证据。
- `needs_relation`：成员事实都已在训练侧，但推断所需的关联尚未发放，只差关联，登记保留但不能出结果。
- `insufficient_evidence`：单位、量纲或包含关系不足以支持推导；有依据的单个数量仍保留。
- `independent`：从已领材料还不能确定该题所求的量。两道题共享一个基础事实不使其丧失全部独立资格。

报告的 `links` 区分跨题关系：`shared_fact`（真正共用的推断素材）、`restatement`（源问法复述、推断链相同）和 `coincidental_value`（只是碰巧数值相同但对象、时点或范围不同的不同问法）。`extractionHoldoutReady` 与 `derivationHoldoutReady` 分别列出两种用途下还能确认的独立材料，`blocked` 标明哪些题只差关联或证据、哪些因重复已领知识不能交入留出。受旧训练限制的推断不影响同题中有充分依据、用途不同的原文抽取。

正式发行后，数量决定随分区固化，可用 `GET /v1/releases/{id}/quantity-rows?partition=train|holdout` 核对每题采用的精确数量证据、关联和推断依赖。`GET /v1/questions/{id}/quantity-lineage` 供旧领取方核对当时的数量解释适用于哪个修订、进入了哪一侧。

撤回提交当前 `version` 和 `reason`。新预检会忽略撤回条目，已有发行的历史清单仍可查。发行中的导出问句被撤回后，两侧文件均停止提供下载，已经领取的副本需由各使用方依馆务流程处理。编辑可从问句的发行记录查到它是被导出、由其他问句代表，还是仅参与过分组。

源码按文字处理、编审流转、发行、存储和 HTTP 契约组织。数据修订和发行保有各自的不可变记录。写入和重放回执一起提交，服务重启后仍可对照。

## 数据范围

仓库中的问句、账号角色和馆务记录为合成资料。相似信号适用于有限的受控中文语料，审校人员负责最终的纳入、意图和证据判断。
