-- =============================================================================
-- 社区邻里二手置换模块  (独立分包 subpackage_exchange)  数据库建表脚本
-- 需求版本：V1.4
-- 目标库  ：MySQL 8.0 / InnoDB / utf8mb4
--
-- 说明：
--   1. 本脚本供宿主后端建表参考。小程序开发自测阶段运行在分包内 Mock 数据层
--      (subpackage_exchange/adapters/mock/db.js)，以 wx Storage 模拟上述表，不依赖本脚本。
--   2. 表名与 Mock 存储 key 的映射见 Mock 套件中的存储键常量，前缀统一为 module_exchange_，
--      与宿主既有表物理隔离，便于整模块上下线。
--   3. 字段名与 Mock 种子数据 (mock-data/seed.js) 1:1 对齐，全部为 snake_case。
--   4. 时间字段统一为 BIGINT，存 Date.now() 毫秒时间戳（与时序一致），
--      便于与小程序端 Mock 层共用同一套相对时间展示逻辑（timeAgo / formatDate）。
--   5. 列表类 JSON 字段（images / tags）统一用 JSON 类型，Mock 侧为 JS 数组，无图时为空数组。
--   6. 由 Mock 层 decorate() 计算出来的展示字段（status_text / time_text 等）为派生字段，
--      不落库，详见文件末尾「非持久化派生字段说明」。
-- =============================================================================

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

-- =============================================================================
-- 表 1/11  模块用户影子表
-- Mock 存储键：tbl_user        （扩展表）
-- 用途：模拟模式自生成用户 / 宿主集成模式由宿主同步落库，仅保存模块所需最小字段。
--       主键 id 与 user_id 取值相同（Mock 种子中两者一致），user_id 单独建唯一索引便于宿主回查。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_user` (
  `id`               VARCHAR(32)  NOT NULL                COMMENT '主键，形如 U1001',
  `user_id`          VARCHAR(32)  NOT NULL                COMMENT '用户ID，与 id 同值；宿主模式下来自宿主 user_id',
  `nickName`         VARCHAR(64)  NOT NULL DEFAULT ''     COMMENT '昵称',
  `avatar`           VARCHAR(255) NOT NULL DEFAULT ''     COMMENT '头像URL，Mock 阶段恒为空串，前端用昵称首字做 CSS 占位',
  `phone`            VARCHAR(20)  NOT NULL DEFAULT ''     COMMENT '手机号明文，仅模拟模式使用，宿主模式不落库',
  `phone_mask`       VARCHAR(20)  NOT NULL DEFAULT ''     COMMENT '脱敏手机号，形如 138****8000，前端只展示该字段',
  `password`         VARCHAR(128) NOT NULL DEFAULT ''     COMMENT '密码散列（core/crypto.js hashPassword 输出），仅模拟模式使用',
  `community_id`     VARCHAR(32)  NOT NULL DEFAULT ''     COMMENT '所属小区ID，当前种子为 C001',
  `role`             VARCHAR(32)  NOT NULL DEFAULT 'user' COMMENT '角色：user 普通用户 / property_admin 物业管理员 / super_admin 超级管理员',
  `agree_disclaimer` TINYINT(1)   NOT NULL DEFAULT 0      COMMENT '是否已勾选发布免责声明：0 未勾选（不可发布） / 1 已勾选',
  `agree_time`       BIGINT       NOT NULL DEFAULT 0      COMMENT '免责声明勾选时间，毫秒时间戳；0 表示未勾选',
  `create_time`      BIGINT       NOT NULL DEFAULT 0      COMMENT '创建时间，毫秒时间戳',
  `update_time`      BIGINT       NOT NULL DEFAULT 0      COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_id` (`user_id`),
  KEY `idx_community` (`community_id`),
  KEY `idx_role` (`role`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='模块用户影子表';

-- =============================================================================
-- 表 2/11  闲置帖
-- Mock 存储键：tbl_goods
-- 状态机：pending_audit -> open -> applying -> negotiating -> done
--                      \-> rejected        \-> offline（用户主动下架 / 举报处置下架）
-- 曝光规则：仅 status 在可见白名单内的帖子才出现在公开列表，
--           pending_audit / rejected / offline / done 不在首页曝光。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_goods` (
  `id`            VARCHAR(32)   NOT NULL                 COMMENT '主键，形如 G1001',
  `user_id`       VARCHAR(32)   NOT NULL                 COMMENT '发布者用户ID',
  `nickName`      VARCHAR(64)   NOT NULL DEFAULT ''      COMMENT '发布者昵称冗余，避免列表联表',
  `avatar`        VARCHAR(255)  NOT NULL DEFAULT ''      COMMENT '发布者头像冗余',
  `title`         VARCHAR(64)   NOT NULL DEFAULT ''      COMMENT '标题，上限 30 字（core/config LIMITS.TITLE_MAX）',
  `category`      VARCHAR(32)   NOT NULL DEFAULT ''      COMMENT '物品分类，取值见 CATEGORY_OPTIONS 字典',
  `type`          VARCHAR(16)   NOT NULL DEFAULT ''      COMMENT '发布类型：exchange 置换 / sale 闲置出售',
  `condition`     VARCHAR(16)   NOT NULL DEFAULT ''      COMMENT '成色：全新 / 几乎全新 / 轻微使用 / 明显瑕疵 / 破损（字段名为 MySQL 保留字，SQL 中需反引号包裹）',
  `exchange_for`  VARCHAR(255)  NOT NULL DEFAULT ''      COMMENT '期望置换物描述，type=sale 时为空串',
  `price`         DECIMAL(10,2) NOT NULL DEFAULT 0.00    COMMENT '出售价格，type=exchange 时为 0',
  `description`   VARCHAR(1000) NOT NULL DEFAULT ''      COMMENT '详细描述，上限 500 字（LIMITS.DESC_MAX）',
  `defect`        VARCHAR(500)  NOT NULL DEFAULT ''      COMMENT '瑕疵说明，上限 200 字（LIMITS.DEFECT_MAX）',
  `images`        JSON          NULL                     COMMENT '图片URL数组，上限 9 张（LIMITS.MAX_GOODS_IMAGES）；Mock 阶段为空数组',
  `longitude`     DECIMAL(10,6) NOT NULL DEFAULT 0.000000 COMMENT '发布点经度（GCJ-02）',
  `latitude`      DECIMAL(10,6) NOT NULL DEFAULT 0.000000 COMMENT '发布点纬度（GCJ-02）',
  `expose_radius` TINYINT       NOT NULL DEFAULT 3       COMMENT '曝光半径(km)：1 / 2 / 3，不可超过 max_radius 配置',
  `community_id`  VARCHAR(32)   NOT NULL DEFAULT ''      COMMENT '所属小区ID',
  `status`        VARCHAR(20)   NOT NULL DEFAULT ''      COMMENT '帖子状态：pending_audit 待审核 / open 待置换 / applying 待处理申请 / negotiating 协商中 / done 已完成 / offline 已下架 / rejected 已驳回',
  `audit_status`  VARCHAR(20)   NOT NULL DEFAULT 'pass'  COMMENT '审核状态：pending 待人工复核 / machine_reject 机器初审驳回 / pass 审核通过 / manual_reject 人工驳回',
  `audit_remark`  VARCHAR(255)  NOT NULL DEFAULT ''      COMMENT '审核备注，机器驳回时记录命中的违禁词',
  `reject_reason` VARCHAR(500)  NOT NULL DEFAULT ''      COMMENT '驳回原因（对用户展示）',
  `offline_reason` VARCHAR(500) NOT NULL DEFAULT ''      COMMENT '下架原因，用户主动下架为「用户主动下架」，举报处置为「举报处理下架：<举报类型>」',
  `pause_flag`    TINYINT(1)    NOT NULL DEFAULT 0       COMMENT '是否暂停接受申请：0 正常 / 1 已暂停',
  `apply_count`   INT           NOT NULL DEFAULT 0       COMMENT '收到的置换申请数',
  `view_count`    INT           NOT NULL DEFAULT 0       COMMENT '浏览量，详情接口每次调用自增',
  `favorite_count` INT          NOT NULL DEFAULT 0       COMMENT '收藏数，收藏/取消收藏时维护',
  `deal_time`     BIGINT        NOT NULL DEFAULT 0       COMMENT '成交时间，毫秒时间戳；未成交为 0',
  `create_time`   BIGINT        NOT NULL DEFAULT 0       COMMENT '发布时间，毫秒时间戳',
  `update_time`   BIGINT        NOT NULL DEFAULT 0       COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  KEY `idx_user_status` (`user_id`, `status`),
  KEY `idx_status_time` (`status`, `create_time`),
  KEY `idx_audit_status` (`audit_status`),
  KEY `idx_category` (`category`),
  KEY `idx_geo` (`longitude`, `latitude`),
  KEY `idx_community` (`community_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='闲置帖';

-- =============================================================================
-- 表 3/11  求物帖
-- Mock 存储键：tbl_want
-- 状态机：pending_audit -> valid -> negotiating -> done
--                      \-> rejected / offline
-- 与闲置帖的两处关键差异：
--   1. 类型字段名为 want_type（exchange 求置换 / purchase 求购），而非 type；
--      列表筛选与机审规则均按 want_type 分支。
--   2. 无 condition / defect / exchange_for，改为 offer_desc（可用于交换的物品）+ max_price（预算上限）。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_want` (
  `id`            VARCHAR(32)   NOT NULL                 COMMENT '主键，形如 W1001',
  `user_id`       VARCHAR(32)   NOT NULL                 COMMENT '发布者用户ID',
  `nickName`      VARCHAR(64)   NOT NULL DEFAULT ''      COMMENT '发布者昵称冗余',
  `avatar`        VARCHAR(255)  NOT NULL DEFAULT ''      COMMENT '发布者头像冗余',
  `title`         VARCHAR(64)   NOT NULL DEFAULT ''      COMMENT '标题，上限 30 字',
  `want_type`     VARCHAR(16)   NOT NULL DEFAULT ''      COMMENT '求物类型：exchange 以物换物 / purchase 不置换、当面购买',
  `category`      VARCHAR(32)   NOT NULL DEFAULT ''      COMMENT '期望物品分类，取值见 CATEGORY_OPTIONS 字典',
  `offer_desc`    VARCHAR(255)  NOT NULL DEFAULT ''      COMMENT '可用于交换的物品描述，want_type=purchase 时为空串，上限 60 字（LIMITS.WANT_ITEM_MAX）',
  `max_price`     DECIMAL(10,2) NOT NULL DEFAULT 0.00    COMMENT '预算上限，want_type=exchange 时为 0',
  `description`   VARCHAR(1000) NOT NULL DEFAULT ''      COMMENT '需求描述，上限 500 字',
  `images`        JSON          NULL                     COMMENT '图片URL数组，上限 6 张（LIMITS.MAX_WANT_IMAGES）',
  `longitude`     DECIMAL(10,6) NOT NULL DEFAULT 0.000000 COMMENT '发布点经度（GCJ-02）',
  `latitude`      DECIMAL(10,6) NOT NULL DEFAULT 0.000000 COMMENT '发布点纬度（GCJ-02）',
  `expose_radius` TINYINT       NOT NULL DEFAULT 3       COMMENT '曝光半径(km)：1 / 2 / 3',
  `community_id`  VARCHAR(32)   NOT NULL DEFAULT ''      COMMENT '所属小区ID',
  `status`        VARCHAR(20)   NOT NULL DEFAULT ''      COMMENT '帖子状态：pending_audit 待审核 / valid 有效 / negotiating 协商中 / done 已达成置换 / offline 已下架 / rejected 已驳回',
  `audit_status`  VARCHAR(20)   NOT NULL DEFAULT 'pass'  COMMENT '审核状态：pending / machine_reject / pass / manual_reject',
  `audit_remark`  VARCHAR(255)  NOT NULL DEFAULT ''      COMMENT '审核备注',
  `reject_reason` VARCHAR(500)  NOT NULL DEFAULT ''      COMMENT '驳回原因（对用户展示）',
  `offline_reason` VARCHAR(500) NOT NULL DEFAULT ''      COMMENT '下架原因',
  `pause_flag`    TINYINT(1)    NOT NULL DEFAULT 0       COMMENT '是否暂停接受申请：0 正常 / 1 已暂停',
  `apply_count`   INT           NOT NULL DEFAULT 0       COMMENT '收到的置换申请数',
  `view_count`    INT           NOT NULL DEFAULT 0       COMMENT '浏览量',
  `favorite_count` INT          NOT NULL DEFAULT 0       COMMENT '收藏数',
  `create_time`   BIGINT        NOT NULL DEFAULT 0       COMMENT '发布时间，毫秒时间戳',
  `update_time`   BIGINT        NOT NULL DEFAULT 0       COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  KEY `idx_user_status` (`user_id`, `status`),
  KEY `idx_status_time` (`status`, `create_time`),
  KEY `idx_audit_status` (`audit_status`),
  KEY `idx_want_type` (`want_type`),
  KEY `idx_category` (`category`),
  KEY `idx_geo` (`longitude`, `latitude`),
  KEY `idx_community` (`community_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='求物帖';

-- =============================================================================
-- 表 4/11  置换申请
-- Mock 存储键：tbl_apply
-- 状态机：pending -> agreed -> done
--                \-> rejected（发布者拒绝）
--                \-> canceled（申请人主动取消 / 发布者终止协商）
-- 会话规则：session_id 在发布者同意(agree)时生成，命名规则 S_<apply_id>，为空表示尚未建会话。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_apply` (
  `id`            VARCHAR(32)  NOT NULL                COMMENT '主键，形如 A1001',
  `post_type`     VARCHAR(16)  NOT NULL DEFAULT ''     COMMENT '关联帖子类型：goods 闲置帖 / want 求物帖',
  `post_id`       VARCHAR(32)  NOT NULL DEFAULT ''     COMMENT '关联帖子ID，与 post_type 共同确定唯一帖子',
  `post_title`    VARCHAR(64)  NOT NULL DEFAULT ''     COMMENT '帖子标题冗余，防止帖子删除后列表无法展示',
  `from_user_id`  VARCHAR(32)  NOT NULL DEFAULT ''     COMMENT '申请人（发起置换方）用户ID',
  `from_nickName` VARCHAR(64)  NOT NULL DEFAULT ''     COMMENT '申请人昵称冗余',
  `to_user_id`    VARCHAR(32)  NOT NULL DEFAULT ''     COMMENT '被申请人（帖子发布者）用户ID',
  `to_nickName`   VARCHAR(64)  NOT NULL DEFAULT ''     COMMENT '被申请人昵称冗余',
  `message`       VARCHAR(500) NOT NULL DEFAULT ''     COMMENT '申请留言，上限 100 字（LIMITS.APPLY_MESSAGE_MAX）；命中引流风控时直接拒绝不落库',
  `status`        VARCHAR(20)  NOT NULL DEFAULT ''     COMMENT '申请状态：pending 待处理 / agreed 已同意 / rejected 已拒绝 / canceled 已取消 / done 已完成',
  `reject_reason` VARCHAR(255) NOT NULL DEFAULT ''     COMMENT '拒绝原因，仅 rejected 时有值',
  `session_id`    VARCHAR(32)  NOT NULL DEFAULT ''     COMMENT 'IM 会话ID，agree 时生成；空串表示未建立会话',
  `create_time`   BIGINT       NOT NULL DEFAULT 0      COMMENT '申请时间，毫秒时间戳',
  `agree_time`    BIGINT       NOT NULL DEFAULT 0      COMMENT '同意时间，毫秒时间戳；未同意为 0',
  `cancel_time`   BIGINT       NOT NULL DEFAULT 0      COMMENT '取消时间，毫秒时间戳；未取消为 0',
  `update_time`   BIGINT       NOT NULL DEFAULT 0      COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  KEY `idx_post` (`post_type`, `post_id`),
  KEY `idx_from` (`from_user_id`, `status`),
  KEY `idx_to` (`to_user_id`, `status`),
  KEY `idx_session` (`session_id`),
  KEY `idx_create_time` (`create_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='置换申请';

-- =============================================================================
-- 表 5/11  成交记录
-- Mock 存储键：tbl_record
-- 生成时机：申请状态为 agreed 后，任一方向「确认成交」时创建，双方各确认一次后 status=done。
-- 评价窗口：deal_time 起 7 个自然日内可评价（social.js EVAL_WINDOW_DAYS = 7）。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_record` (
  `id`                VARCHAR(32)  NOT NULL             COMMENT '主键，形如 R1001',
  `apply_id`          VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '关联申请ID，唯一（一次申请最多一条成交记录）',
  `post_type`         VARCHAR(16)  NOT NULL DEFAULT ''  COMMENT '帖子类型：goods / want',
  `post_id`           VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '帖子ID',
  `post_title`        VARCHAR(64)  NOT NULL DEFAULT ''  COMMENT '帖子标题冗余',
  `from_user_id`      VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '甲方（申请发起方）用户ID',
  `from_nickName`     VARCHAR(64)  NOT NULL DEFAULT ''  COMMENT '甲方昵称冗余',
  `to_user_id`        VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '乙方（帖子发布方）用户ID',
  `to_nickName`       VARCHAR(64)  NOT NULL DEFAULT ''  COMMENT '乙方昵称冗余',
  `community_id`      VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '所属小区ID',
  `deal_place`        VARCHAR(255) NOT NULL DEFAULT ''  COMMENT '约定交割地点，确认成交时由用户填写',
  `status`            VARCHAR(20)  NOT NULL DEFAULT ''  COMMENT '成交状态：pending 待双方确认 / done 已成交 / canceled 已取消',
  `from_confirm`      TINYINT(1)   NOT NULL DEFAULT 0   COMMENT '甲方是否已确认：0 / 1',
  `to_confirm`        TINYINT(1)   NOT NULL DEFAULT 0   COMMENT '乙方是否已确认：0 / 1',
  `from_confirm_time` BIGINT       NOT NULL DEFAULT 0   COMMENT '甲方确认时间，毫秒时间戳',
  `to_confirm_time`   BIGINT       NOT NULL DEFAULT 0   COMMENT '乙方确认时间，毫秒时间戳',
  `deal_time`         BIGINT       NOT NULL DEFAULT 0   COMMENT '成交时间（双方均确认的时间），毫秒时间戳；评价窗口以此为基准',
  `from_evaluated`    TINYINT(1)   NOT NULL DEFAULT 0   COMMENT '甲方是否已评价：0 / 1',
  `to_evaluated`      TINYINT(1)   NOT NULL DEFAULT 0   COMMENT '乙方是否已评价：0 / 1',
  `remark`            VARCHAR(500) NOT NULL DEFAULT ''  COMMENT '备注',
  `create_time`       BIGINT       NOT NULL DEFAULT 0   COMMENT '创建时间，毫秒时间戳',
  `update_time`       BIGINT       NOT NULL DEFAULT 0   COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_apply_id` (`apply_id`),
  KEY `idx_from` (`from_user_id`, `status`),
  KEY `idx_to` (`to_user_id`, `status`),
  KEY `idx_post` (`post_type`, `post_id`),
  KEY `idx_deal_time` (`deal_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='成交记录';

-- =============================================================================
-- 表 6/11  成交评价
-- Mock 存储键：tbl_evaluate
-- 规则：一次成交记录中同一用户只能评价一次；评分 1~5 星；内容上限 200 字；图片上限 3 张。
--      status 非 pass 的评价不计入信用分，也不在他人主页展示。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_evaluate` (
  `id`            VARCHAR(32)   NOT NULL                COMMENT '主键，形如 E1001',
  `record_id`     VARCHAR(32)   NOT NULL DEFAULT ''     COMMENT '关联成交记录ID',
  `post_id`       VARCHAR(32)   NOT NULL DEFAULT ''     COMMENT '关联帖子ID',
  `post_type`     VARCHAR(16)   NOT NULL DEFAULT ''     COMMENT '帖子类型：goods / want',
  `from_user_id`  VARCHAR(32)   NOT NULL DEFAULT ''     COMMENT '评价人用户ID',
  `from_nickName` VARCHAR(64)   NOT NULL DEFAULT ''     COMMENT '评价人昵称冗余',
  `to_user_id`    VARCHAR(32)   NOT NULL DEFAULT ''     COMMENT '被评价人用户ID，信用分按其聚合',
  `to_nickName`   VARCHAR(64)   NOT NULL DEFAULT ''     COMMENT '被评价人昵称冗余',
  `score`         TINYINT       NOT NULL DEFAULT 5      COMMENT '评分 1~5 星；平均分 <4 会将该用户信用置为 violation',
  `tags`          JSON          NULL                    COMMENT '评价标签数组，取值见 EVAL_TAGS 字典',
  `content`       VARCHAR(500)  NOT NULL DEFAULT ''     COMMENT '评价内容，上限 200 字',
  `images`        JSON          NULL                    COMMENT '图片URL数组，上限 3 张（LIMITS.MAX_EVAL_IMAGES）',
  `anonymous`     TINYINT(1)    NOT NULL DEFAULT 0      COMMENT '是否匿名：0 实名 / 1 匿名（前端展示为「匿名用户」）',
  `status`        VARCHAR(20)   NOT NULL DEFAULT 'pass' COMMENT '审核状态：pass 通过 / pending_audit 待审 / rejected 驳回；仅 pass 计入信用分',
  `audit_remark`  VARCHAR(255)  NOT NULL DEFAULT ''     COMMENT '审核备注',
  `create_time`   BIGINT        NOT NULL DEFAULT 0      COMMENT '评价时间，毫秒时间戳',
  `update_time`   BIGINT        NOT NULL DEFAULT 0      COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  KEY `idx_record` (`record_id`),
  KEY `idx_to_status` (`to_user_id`, `status`),
  KEY `idx_from` (`from_user_id`),
  KEY `idx_status_time` (`status`, `create_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='成交评价';

-- =============================================================================
-- 表 7/11  举报工单
-- Mock 存储键：tbl_report
-- 状态机：pending -> processing -> handled
--                                \-> archived
-- target_type 白名单：goods / want / user / message（与 core/config.js REPORT_TARGET_TYPES 一致）
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_report` (
  `id`                VARCHAR(32)  NOT NULL             COMMENT '主键，形如 RP1001',
  `reporter_id`       VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '举报人用户ID',
  `reporter_nickName` VARCHAR(64)  NOT NULL DEFAULT ''  COMMENT '举报人昵称冗余',
  `target_type`       VARCHAR(16)  NOT NULL DEFAULT 'goods' COMMENT '举报对象类型：goods 闲置帖 / want 求物帖 / user 用户 / message 聊天消息',
  `target_id`         VARCHAR(64)  NOT NULL DEFAULT ''  COMMENT '举报对象ID',
  `target_title`      VARCHAR(255) NOT NULL DEFAULT ''  COMMENT '举报对象标题冗余，由服务端按 target_type 回查填充而不是前端传入',
  `target_user_id`    VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '被举报内容归属用户ID',
  `type`              VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '举报类型，取值见 REPORT_TYPES 字典（违禁物品 / 物品描述虚假 / 隐瞒瑕疵 / 广告刷屏 / 诱导站外交易 / 辱骂骚扰 / 其他）',
  `description`       VARCHAR(500) NOT NULL DEFAULT ''  COMMENT '举报说明，必填，上限 200 字（LIMITS.REMARK_MAX）',
  `images`            JSON         NULL                 COMMENT '凭证图片URL数组，上限 3 张（LIMITS.MAX_REPORT_IMAGES）',
  `session_id`        VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '举报聊天消息时关联的会话ID，用于服务端调取聊天取证',
  `status`            VARCHAR(20)  NOT NULL DEFAULT 'pending' COMMENT '工单状态：pending 待处理 / processing 处理中 / handled 已处理 / archived 已归档',
  `handler_id`        VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '处置人（管理端）用户ID',
  `handle_result`     VARCHAR(20)  NOT NULL DEFAULT ''  COMMENT '处置结果：ignore 不予处理 / warn 警告教育 / offline 下架内容 / limit_publish 限制发布 / ban 模块封禁',
  `handle_remark`     VARCHAR(500) NOT NULL DEFAULT ''  COMMENT '处置说明',
  `evidence`          TEXT         NULL                 COMMENT '风控取证信息，如「帖子标题命中违禁词库[contraband]：仿真枪」',
  `side_effects`      VARCHAR(500) NOT NULL DEFAULT ''  COMMENT '处置副作用回执，如「帖子已下架；已限制该用户发布 7 天」，分号分隔',
  `create_time`       BIGINT       NOT NULL DEFAULT 0   COMMENT '举报时间，毫秒时间戳',
  `handle_time`       BIGINT       NOT NULL DEFAULT 0   COMMENT '处置时间，毫秒时间戳；未处置为 0',
  `update_time`       BIGINT       NOT NULL DEFAULT 0   COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  KEY `idx_reporter` (`reporter_id`, `create_time`),
  KEY `idx_status` (`status`, `create_time`),
  KEY `idx_target` (`target_type`, `target_id`),
  KEY `idx_target_user` (`target_user_id`),
  KEY `idx_type` (`type`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='举报工单';

-- =============================================================================
-- 表 8/11  用户管控
-- Mock 存储键：tbl_control
-- 用途：举报处置结果为 limit_publish / ban 时写入；发布与申请前置校验时按 effective 状态拦截。
-- 联动：credit = limited（存在 effective 管控）；有历史管控记录、或有评价且均分 <4 时 credit = violation；
-- 无评价（count=0）不判违规，credit = good。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_user_control` (
  `id`                   VARCHAR(32)  NOT NULL             COMMENT '主键，形如 CT1001',
  `user_id`              VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '被管控用户ID',
  `nickName`             VARCHAR(64)  NOT NULL DEFAULT ''  COMMENT '被管控用户昵称冗余',
  `type`                 VARCHAR(20)  NOT NULL DEFAULT ''  COMMENT '管控类型：limit_publish 临时限制发布 / ban 模块永久封禁',
  `reason`               VARCHAR(500) NOT NULL DEFAULT ''  COMMENT '管控原因，形如「举报工单 RP1001：违禁物品 - ...」',
  `report_id`            VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '来源举报工单ID',
  `operator_id`          VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '操作人（管理端）用户ID',
  `start_time`           BIGINT       NOT NULL DEFAULT 0   COMMENT '管控生效时间，毫秒时间戳',
  `end_time`             BIGINT       NOT NULL DEFAULT 0   COMMENT '管控失效时间，毫秒时间戳；ban 类型可设为远期或 0 表示永久',
  `status`               VARCHAR(20)  NOT NULL DEFAULT 'effective' COMMENT '管控状态：effective 生效中 / released 已解除 / expired 已到期',
  `release_time`         BIGINT       NOT NULL DEFAULT 0   COMMENT '解除时间，毫秒时间戳',
  `release_operator_id`  VARCHAR(32)  NOT NULL DEFAULT ''  COMMENT '解除操作人用户ID',
  `release_remark`       VARCHAR(500) NOT NULL DEFAULT ''  COMMENT '解除说明',
  `create_time`          BIGINT       NOT NULL DEFAULT 0   COMMENT '创建时间，毫秒时间戳',
  `update_time`          BIGINT       NOT NULL DEFAULT 0   COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  KEY `idx_user_status` (`user_id`, `status`),
  KEY `idx_end_time` (`end_time`),
  KEY `idx_report` (`report_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='用户管控';

-- =============================================================================
-- 表 9/11  模块配置
-- Mock 存储键：tbl_config
-- 用途：管理后台可按 config_key 覆盖文案、上限、灰度小区等；Mock 层首次初始化写入 DEFAULT_CONFIG。
--       config_value 统一用字符串存储，服务端按 config_key 语义转换类型。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_config` (
  `id`           VARCHAR(32)  NOT NULL             COMMENT '主键，形如 CF1001（Mock 种子按 DEFAULT_CONFIG 顺序生成）',
  `config_key`    VARCHAR(64)  NOT NULL             COMMENT '配置键，见下方默认配置 INSERT',
  `config_value` VARCHAR(1000) NOT NULL DEFAULT ''  COMMENT '配置值（字符串），布尔用 0/1，数字用字符串形式',
  `remark`        VARCHAR(255) NOT NULL DEFAULT ''  COMMENT '配置说明',
  `create_time`   BIGINT       NOT NULL DEFAULT 0   COMMENT '创建时间，毫秒时间戳',
  `update_time`   BIGINT       NOT NULL DEFAULT 0   COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_config_key` (`config_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='模块配置';

-- =============================================================================
-- 表 10/11  收藏  （扩展表）
-- Mock 存储键：tbl_favorite
-- 唯一性：(user_id, post_type, post_id) 联合唯一，切换收藏即插入/删除该行。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_favorite` (
  `id`          VARCHAR(32) NOT NULL             COMMENT '主键，形如 F1001',
  `user_id`     VARCHAR(32) NOT NULL DEFAULT ''  COMMENT '收藏人用户ID',
  `post_type`   VARCHAR(16) NOT NULL DEFAULT ''  COMMENT '帖子类型：goods / want',
  `post_id`     VARCHAR(32) NOT NULL DEFAULT ''  COMMENT '帖子ID',
  `create_time` BIGINT      NOT NULL DEFAULT 0   COMMENT '收藏时间，毫秒时间戳',
  `update_time` BIGINT      NOT NULL DEFAULT 0   COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_post` (`user_id`, `post_type`, `post_id`),
  KEY `idx_user_time` (`user_id`, `create_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='收藏（扩展）';

-- =============================================================================
-- 表 11/11  IM 聊天消息  （扩展表）
-- Mock 存储键：tbl_message
-- 会话模型：不单独建会话表，会话由 message 按 session_id 派生，session_id = S_<apply_id>。
-- 风控落库：命中引流内容的用户在应用层不拦截，消息照常落库并置 blocked=1 + block_reason，
--           返回 RISK_BLOCKED(3001)；前端将 blocked 消息对双方展示为「已拦截」占位。
-- =============================================================================
CREATE TABLE IF NOT EXISTS `module_exchange_message` (
  `id`           VARCHAR(32)   NOT NULL             COMMENT '主键，形如 M1001',
  `session_id`   VARCHAR(32)   NOT NULL DEFAULT ''  COMMENT '会话ID，规则 S_<apply_id>',
  `post_type`    VARCHAR(16)   NOT NULL DEFAULT ''  COMMENT '关联帖子类型：goods / want',
  `post_id`      VARCHAR(32)   NOT NULL DEFAULT ''  COMMENT '关联帖子ID',
  `apply_id`     VARCHAR(32)   NOT NULL DEFAULT ''  COMMENT '关联置换申请ID',
  `from_user_id` VARCHAR(32)   NOT NULL DEFAULT ''  COMMENT '发送方用户ID；系统消息固定为 system',
  `to_user_id`   VARCHAR(32)   NOT NULL DEFAULT ''  COMMENT '接收方用户ID；系统消息为空串',
  `type`         VARCHAR(16)   NOT NULL DEFAULT 'text' COMMENT '消息类型：text 文本 / system 系统消息 / image 图片（预留）',
  `content`      VARCHAR(500)  NOT NULL DEFAULT ''  COMMENT '消息内容，文本上限 100 字（LIMITS.MESSAGE_MAX）',
  `blocked`      TINYINT(1)    NOT NULL DEFAULT 0   COMMENT '是否被风控拦截：0 正常 / 1 已拦截（仅落库取证，对双方隐藏正文）',
  `block_reason` VARCHAR(255)  NOT NULL DEFAULT ''  COMMENT '拦截原因，如「命中引流规则：手机号」',
  `read_flag`    TINYINT(1)    NOT NULL DEFAULT 0   COMMENT '已读标记：0 未读 / 1 已读',
  `create_time`  BIGINT        NOT NULL DEFAULT 0   COMMENT '发送时间，毫秒时间戳',
  `update_time`  BIGINT        NOT NULL DEFAULT 0   COMMENT '更新时间，毫秒时间戳',
  PRIMARY KEY (`id`),
  KEY `idx_session_time` (`session_id`, `create_time`),
  KEY `idx_to_unread` (`to_user_id`, `read_flag`),
  KEY `idx_apply` (`apply_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='IM聊天消息（扩展）';

-- =============================================================================
-- 初始化数据：module_exchange_config 默认配置
-- 与 core/config.js 的 DEFAULT_CONFIG 完全一致，服务端可在此基础上追加配置项。
-- =============================================================================
INSERT INTO `module_exchange_config` (`id`, `config_key`, `config_value`, `remark`, `create_time`, `update_time`) VALUES
('CF1001', 'run_mode',              'simulate', '运行模式：simulate 独立模拟 / host 宿主集成', UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1002', 'api_mode',              'mock',     '数据源：mock 分包内 / remote 真实后端',       UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1003', 'module_switch',         '1',        '模块总开关：1 开启 0 关闭',                    UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1004', 'max_daily_publish',     '5',        '每日发布总条数上限（闲置+求物合并计数）',        UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1005', 'max_radius',            '3',        '最大曝光半径，不可超过 3km',                   UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1006', 'gray_community_ids',    '',         '灰度小区ID，空表示全部开放',                   UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1007', 'text_home_safety',      '本模块仅信息展示，交易请在公共区域当面验货，请勿线上转账，交易风险自行承担。', '首页顶部安全提示', UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1008', 'text_publish_disclaimer','本人确认所发布信息真实，同意平台仅提供信息撮合服务，线下交割风险自行承担。', '发布页免责勾选文案', UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1009', 'text_chat_safety',      '请勿脱离平台转账，建议在公共区域面交，谨防诈骗。', 'IM 顶部风险提示',   UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1010', 'text_location_tip',     '需要获取您的位置，用于展示周边闲置，开启定位后才可发布帖子。', '定位权限提示', UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1011', 'text_confirm_deal',     '请确认双方已当面完成物品交换，平台不参与实物交割。', '成交确认弹窗文案', UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000),
('CF1012', 'text_forbidden',        '您发布的内容存在违禁或违规信息，已被拦截，请修改后重新提交。', '违禁违规拦截提示', UNIX_TIMESTAMP()*1000, UNIX_TIMESTAMP()*1000)
ON DUPLICATE KEY UPDATE `remark` = VALUES(`remark`);

-- =============================================================================
-- 初始化数据：用户管控（可选，仅用于演示数据回放，正式环境留空）
-- =============================================================================
-- INSERT INTO `module_exchange_user_control`
--   (`id`, `user_id`, `nickName`, `type`, `reason`, `report_id`, `operator_id`,
--    `start_time`, `end_time`, `status`, `release_time`, `release_operator_id`, `release_remark`,
--    `create_time`, `update_time`)
-- VALUES
--   ('CT1001', 'U2003', '数码爱好者', 'limit_publish',
--    '举报核实：帖子描述与实物不符，隐瞒屏幕裂纹程度', 'RP9001', 'U9001',
--    UNIX_TIMESTAMP()*1000 - 20*86400000, UNIX_TIMESTAMP()*1000 - 13*86400000, 'released',
--    UNIX_TIMESTAMP()*1000 - 13*86400000, 'U9001', '限制期满自动解除，用户已补充瑕疵说明。',
--    UNIX_TIMESTAMP()*1000 - 20*86400000, UNIX_TIMESTAMP()*1000 - 13*86400000);

-- =============================================================================
-- 非持久化派生字段说明
--
-- 以下字段由前端 Mock 层 decorate() / service 层 decorate() 在读取时计算，
-- 仅存在于接口返回的 data 中，不落库；后端在 remote 模式下需自行计算并随响应下发。
--
-- 1) 帖子（module_exchange_goods / module_exchange_want）  来源：adapters/mock/post.js decorate()
--    post_type      由字段形状启发式推导：存在 want_type 且无 type => 'want'，否则有 type => 'goods'；
--                   建议后端直接按来源表显式下发，不要沿用该启发式。
--    status_text    STATUS_TEXT[status]，如 open->待置换、valid->有效（注意：没有「在架」这一文案）
--    status_tag     状态标签样式 key：tag-primary / tag-info / tag-warn / tag-danger / tag
--    type_text      type_text = GOODS_TYPE_TEXT[type] 或 WANT_TYPE_TEXT[want_type]
--    time_text      util.timeAgo(create_time) 相对时间
--    distance_text  location.distanceText(_distance)，_distance < 0 时为空串；
--                   详情接口固定 _distance = -1，因此详情页 distance_text 恒为空串
--    is_owner       当前访客是否为帖子作者
--    cover_text     标题首字，用于无图时的 CSS 占位
--    audit_text     仅「我的发布」列表返回：AUDIT_STATUS_TEXT[audit_status]
--
-- 2) 置换申请（module_exchange_apply）  来源：adapters/mock/apply.js decorate()
--    status_text    APPLY_STATUS_TEXT[status]
--    time_text      util.timeAgo(create_time)
--    post           { id, title, category, status, status_text, type_text, cover_text } 或 null（帖子已删）
--
-- 3) 成交记录（module_exchange_record）  来源：adapters/mock/record.js decorate()
--    status_text    完成/取消/待确认三态中文
--    time_text      deal_time 存在时用 formatDate(deal_time)，否则 timeAgo(create_time)
--    from_evaluated / to_evaluated   由 0/1 转为布尔
--    post           { id, title, category, cover_text, type_text }；帖子已删时回退用 post_title 兜底
--    evaluated_count 该记录下的评价条数
--    注意：listMine 额外补 role / peer_name / my_evaluated；getById 额外补 role / my_confirmed /
--          peer_confirmed / peer_id / peer_name / my_evaluated。decorate 本身不产出 post_title。
--
-- 4) 评价（module_exchange_evaluate）  来源：adapters/mock/social.js evalDecorate()
--    time_text      util.formatDate(create_time) 绝对时间（与帖子列表的相对时间不同）
--    anonymous_text / show_name   匿名时为「匿名用户」，否则为 from_nickName
--    is_mine        当前访客是否为评价人
--    stars          长度为 5 的布尔数组，用于渲染星条
--    listForUser 额外返回 summary = { count, avg, good, bad }
--
-- 5) 举报工单（module_exchange_report）  来源：adapters/mock/social.js reportDecorate()
--    status_text      REPORT_STATUS_TEXT[status]
--    time_text        util.formatTime(create_time)
--    handle_time_text 未处置时为空串
--    result_text      handle_result 的中文映射
--    注意：service 层 mine() 会再跑一次自己的 decorate，把 time_text 覆盖为相对时间 timeAgo；
--          因此「我的举报」列表与「管理端工单列表」的同名字段语义不同，后端需按端区分。
--    getById 额外返回 chat_evidence（该会话全部消息）与 target_user（脱敏用户信息）
--    list（管理端）额外返回 pending（待处理工单数）
--
-- 6) 会话（module_exchange_message 派生）  来源：adapters/mock/chat.js
--    listSessions 行：session_id / apply_id / apply_status / post_type / post_id / post_title /
--                     post_status / post_cover_text / peer_id / peer_name / peer_avatar /
--                     last_content（被拦截时为「[消息已被安全拦截]」）/ last_type / last_time /
--                     last_time_text / unread
--                     注意未读字段名是 unread（不是 unread_count）
--    getSession 体：session_id / apply（db 原始行，不含 status_text）/ peer{user_id,nickName,avatar}（无 phone_mask）
--                   / post{id,title,status,post_type,status_text} / messages
--    service 层还会注入 messages 中的屏蔽标记与 safety_tip 配置文案
--
-- 7) 信用（module_exchange_user_control + evaluate 聚合）  来源：adapters/mock/user.js getCredit()
--    { user_id, score, count, credit, creditText, violation_count, good_rate }
--    注意字段名是 count（不是 creditCount）；无任何评价时 score = 0，但不参与均分判定
--    （count=0 不判违规，credit = good）；展示层在 count = 0 时显示「暂无交易评价」并置灰。
--
-- 8) 收藏列表  来源：adapters/mock/social.js listFavorites()
--    行结构 = 帖子 decorate() 的全部字段 + post_type + favorite_time；
--    不含 post_id（帖子ID 在行自身的 id 上）与 is_favorite，
--    前端需自行补这两个字段，否则卡片收藏态无法点亮。
--    已删除的帖子会被静默跳过，导致 total 与 list.length 不一致。
-- =============================================================================

SET FOREIGN_KEY_CHECKS = 1;
