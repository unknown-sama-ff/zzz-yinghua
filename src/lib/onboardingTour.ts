import type { AppRoute } from './navigation';

export type TourContextId = AppRoute | 'free-create';

export interface TourContextMeta {
  id: TourContextId;
  label: string;
  seenKey: string;
}

export interface TourStep {
  id: string;
  title: string;
  body: string;
  selectors: readonly string[];
}

export interface TourRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TourSpotGeometry {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TourCardGeometry {
  left: number;
  top: number;
}

export interface TourPlacementResult {
  spot: TourSpotGeometry | null;
  card: TourCardGeometry;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const TOUR_AUTO_ENABLED_KEY = 'yinghua_tour_auto_v1';

export const TOUR_META: Record<TourContextId, TourContextMeta> = {
  home: { id: 'home', label: '首页导览', seenKey: 'yinghua_tour_seen_home_v1' },
  assets: { id: 'assets', label: '角色素材引导', seenKey: 'yinghua_tour_seen_assets_v1' },
  yinghua: { id: 'yinghua', label: '影画创作引导', seenKey: 'yinghua_tour_seen_yinghua_v1' },
  poster: { id: 'poster', label: '海报创作引导', seenKey: 'yinghua_tour_seen_poster_v1' },
  gallery: { id: 'gallery', label: '画廊引导', seenKey: 'yinghua_tour_seen_gallery_v1' },
  memes: { id: 'memes', label: '表情包工坊引导', seenKey: 'yinghua_tour_seen_memes_v1' },
  puzzle: { id: 'puzzle', label: '美图拼图引导', seenKey: 'yinghua_tour_seen_puzzle_v1' },
  reverse: { id: 'reverse', label: '看图反推引导', seenKey: 'yinghua_tour_seen_reverse_v1' },
  denoise: { id: 'denoise', label: '图片降噪引导', seenKey: 'yinghua_tour_seen_denoise_v1' },
  prompts: { id: 'prompts', label: '提示词画廊引导', seenKey: 'yinghua_tour_seen_prompts_v1' },
  'free-create': { id: 'free-create', label: '自由创作引导', seenKey: 'yinghua_tour_seen_free_create_v1' },
};

export const ALL_TOUR_CONTEXTS = Object.keys(TOUR_META) as TourContextId[];

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function resolveTourContext(route: AppRoute, freeCreateOpen: boolean): TourContextId {
  return freeCreateOpen ? 'free-create' : route;
}

export function tourButtonLabel(ctx: TourContextId): string {
  const meta = TOUR_META[ctx] ?? TOUR_META.home;
  return `新手引导（当前：${meta.label}，点击随时重看）`;
}

export function readTourSeen(ctx: TourContextId, storage: StorageLike | null = defaultStorage()): boolean {
  const meta = TOUR_META[ctx];
  if (!meta || !storage) return false;
  try {
    return storage.getItem(meta.seenKey) === '1';
  } catch {
    return false;
  }
}

export function markTourSeen(ctx: TourContextId, storage: StorageLike | null = defaultStorage()): void {
  const meta = TOUR_META[ctx];
  if (!meta || !storage) return;
  try {
    storage.setItem(meta.seenKey, '1');
  } catch {
    // Ignore private-mode / quota storage errors.
  }
}

export function resetAllTourSeen(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  for (const ctx of ALL_TOUR_CONTEXTS) {
    try {
      storage.removeItem(TOUR_META[ctx].seenKey);
    } catch {
      // Ignore storage errors.
    }
  }
}

export function readTourAutoEnabled(storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(TOUR_AUTO_ENABLED_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeTourAutoEnabled(enabled: boolean, storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(TOUR_AUTO_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage errors.
  }
}

export function buildTourSteps(ctx: TourContextId): readonly TourStep[] {
  switch (ctx) {
    case 'home':
      return [
        {
          id: 'home-routes',
          title: '两条核心创作路线',
          body: '想对话生图、多图参考或批量换角色/换背景，点「自由创作」；想制作角色三视图、拆解图、绝区零风格影画与海报，点「进入角色工坊」。',
          selectors: ['.hero-actions', '.exhibition-hero'],
        },
        {
          id: 'home-nav',
          title: '全站工具一键切换',
          body: '顶部导航串联了角色工坊、画廊、表情包工坊、美图拼图、看图反推、图片降噪与提示词画廊；生图等待时切去玩拼图，任务会在后台继续运行。',
          selectors: ['.studio-navigation'],
        },
        {
          id: 'home-settings',
          title: '先确认生图通道与偏好设置',
          body: '开始生图前可先打开右上角「设置」，开启作者免费通道或填写自己的 API Key 与精细度；这里也能切换鼠标落樱特效、降噪开关和自动引导偏好。',
          selectors: ['.studio-settings-button'],
        },
        {
          id: 'home-free-create',
          title: '任意页面随时唤出自由创作',
          body: '无论当前在哪个页面，点这里都能弹出悬浮创作工作台，支持多会话并发、参考图复用与 GIF 动图创作，收起后会话自动保留。',
          selectors: ['.studio-nav-create'],
        },
        {
          id: 'home-continue',
          title: '进入各页面会自动接续专属引导',
          body: '这只是首页总览——首次进入「角色工坊」「表情包工坊」「美图拼图」「看图反推」「图片降噪」或打开「自由创作」时，系统都会自动弹出该页专属引导。以后随时点右上角灯泡均可重播！',
          selectors: ['#studio-tour-trigger'],
        },
      ];

    case 'assets':
      return [
        {
          id: 'assets-name',
          title: '先填写角色名字（必填）',
          body: '支持中英文（如 CORIN / 可琳）。生成三视图、角色拆解图设定与影画大字署名都会自动带入这个名字。',
          selectors: ['.character-identity', '#character-name'],
        },
        {
          id: 'assets-upload',
          title: '上传主立绘 & 自动跟随取色',
          body: '拖入或点击上传角色立绘后，整个工坊的主题配色会自动染成你的角色颜色；这里还能给角色换装并保留换装历史。',
          selectors: ['[data-inpaint-zone="upload"]'],
        },
        {
          id: 'assets-three-view',
          title: '没有三视图？这里一键补全',
          body: '只有单张立绘时，上传正面原图（可选补侧面/背面）即可一键生成标准三视图，让后续影画与海报保持角色高度一致。',
          selectors: ['[data-inpaint-zone="three-view"]'],
        },
        {
          id: 'assets-breakdown',
          title: '角色拆解图让细节更稳定',
          body: '基于三视图与原图生成带中文注释的角色拆解设定图，给后续影画创作提供更精准的服饰与配饰参考，切换角色时会自动配对。',
          selectors: ['.character-breakdown-panel'],
        },
        {
          id: 'assets-next',
          title: '素材就绪，前往影画或海报创作',
          body: '准备好角色后，点「开始影画创作」或顶部子标签切换过去；首次进入影画/海报页时系统也会自动接续专属引导，随时点灯泡重看。',
          selectors: ['.workshop-tabs', '.workshop-next'],
        },
      ];

    case 'yinghua':
      return [
        {
          id: 'yinghua-settings',
          title: '文字开关、语言与动作设置',
          body: '右上角可控制影画文字开关和中英文；展开「动作与角色设置」还能自定义角色动态、微动态细节或上传武器/道具附加参考。',
          selectors: ['.yinghua-settings', '.yinghua-toolbar'],
        },
        {
          id: 'yinghua-mode',
          title: '选择零命生成模式',
          body: '「两阶段生成」会先画动作底稿，确认满意后再转零命剪影且每步可单独重试；也可切到「直接生成」一步出图。',
          selectors: ['.yinghua-mode-row'],
        },
        {
          id: 'yinghua-chain',
          title: '按接力链路逐步完成：零命 → 三命 → 六命',
          body: '先生成零命剪影，再升级三命半彩，最后生成六命全彩（支持阳/阴正反面切换）。重新生成前序图层会自动清空后续图层，保证画面严丝合缝。',
          selectors: ['.yinghua-step-navigation'],
        },
        {
          id: 'yinghua-viewer',
          title: '分层影画鉴赏 & 局部修图',
          body: '出图后可在下方绝区零风格查看器中逐块点亮 01–06 区域并导出合成图；若想微调局部细节，点左下角「编辑图片」按钮即可涂抹重绘。随时点灯泡可重播。',
          selectors: ['[data-tour="yinghua-viewer"]', '#yinghua-current-stage'],
        },
      ];

    case 'poster':
      return [
        {
          id: 'poster-variants',
          title: '选择作者推荐的海报风格',
          body: '支持「海报版」「自由版」「意外版」「剪影版」四种风格切换，点击下方参考样张可随时放大查看排版与质感细节。',
          selectors: ['[data-tour="poster-variants"]', '[data-inpaint-zone="poster"]'],
        },
        {
          id: 'poster-prompt',
          title: '自动带入角色名与提取配色',
          body: '提示词会自动填入你的角色名和提取出的主色/点缀色，也可以自由编辑微调；每种风格独立保留修改，随时可点「恢复默认」。',
          selectors: ['#poster-prompt'],
        },
        {
          id: 'poster-run',
          title: '一键生成并支持局部编辑',
          body: '生成时优先使用角色三视图（未生成则自动回退到主立绘）。成图后可下载、保存到画廊，或点左下角「编辑图片」按钮涂抹重绘局部细节。',
          selectors: ['[data-tour="poster-run"]'],
        },
        {
          id: 'poster-replay',
          title: '随时点右上角灯泡重看',
          body: '回「角色素材」更换立绘或换装后，海报配色会自动更新；需要回顾操作时再点右上角灯泡即可。',
          selectors: ['#studio-tour-trigger'],
        },
      ];

    case 'memes':
      return [
        {
          id: 'memes-character',
          title: '上传角色图或一键复用当前角色',
          body: '上传一张清晰的角色图决定画谁，或者直接点「复用当前角色」沿用你在角色工坊准备好的主立绘。',
          selectors: ['.meme-character'],
        },
        {
          id: 'memes-refs',
          title: '可选画风参考与共用表情参考',
          body: '「风格参考」控制 Q 版比例与线条上色（不传则沿用原画风）；「共用表情参考」模仿整套神态与梗图张力，各最多 3 张。',
          selectors: ['.meme-references'],
        },
        {
          id: 'memes-grid',
          title: '自定义九宫格 / 15 格文案与神态',
          body: '自由切换九宫格或 15 格，逐格编辑配文、动作描述与单格专属参考图；点「一键全套无字」可快速制作纯表情包。',
          selectors: ['.meme-content-heading', '.meme-content'],
        },
        {
          id: 'memes-generate',
          title: '整套生成、调切线与打包下载',
          body: '一次生成透明 PNG 并自动拆成单张；拆图边缘有偏差时可展开「调整拆图切线」（不消耗额度），还支持单张重做与 ZIP 打包下载。',
          selectors: ['.meme-generate-bar'],
        },
      ];

    case 'puzzle':
      return [
        {
          id: 'puzzle-modes',
          title: '两种拼图模式与三档难度',
          body: '「经典拼图」自由拖拽吸附，可选大/中/小块难度；「zzz风格拼图」通过拖拽或依次点选两格交换归位，随时自由切换。',
          selectors: ['.puzzle-options'],
        },
        {
          id: 'puzzle-tools',
          title: '原图参考、声效与随机换图',
          body: '卡住时点「查看原图」对照参考，也可以开关拼接声效、重新打乱，或点「换一张」从社区画廊随机抽取新作品。',
          selectors: ['.puzzle-tools'],
        },
        {
          id: 'puzzle-mat',
          title: '自由拼接，完成后解锁 2.5D 视差',
          body: '拖动碎片靠近即可吸附成组（键盘方向键也可微调）；全部拼完会自动进入悬浮相片与 2.5D 分层视差鉴赏！',
          selectors: ['.puzzle-mat'],
        },
        {
          id: 'puzzle-replay',
          title: '生图等待时的解压好去处',
          body: '其他页面生图排队时切来拼一局，后台生图不会中断，切走时当前拼图进度也会保留。随时点右上角灯泡可重看本引导。',
          selectors: ['#studio-tour-trigger'],
        },
      ];

    case 'reverse':
      return [
        {
          id: 'reverse-source',
          title: '上传参考图并选择目标工具',
          body: '拖入或点击上传参考图片，选择目标生图工具；如果特别想保留原角色的发型、服装或版面结构，可在下方输入框补充说明。',
          selectors: ['.image-prompt-source'],
        },
        {
          id: 'reverse-output',
          title: '获取中英文与可替换模板',
          body: '点击「反推提示词」后，右侧会输出中文、英文和带【占位符】的可复用模板，一键复制即可带去「自由创作」复刻画风。',
          selectors: ['.image-prompt-output'],
        },
        {
          id: 'reverse-settings',
          title: '视觉模型与隐私说明',
          body: '反推默认使用作者视觉模型通道，也可在右上角「设置」中填入自己的视觉模型；图片仅用于本次分析，不会自动公开到画廊。',
          selectors: ['.studio-settings-button', '#studio-tour-trigger'],
        },
      ];

    case 'denoise':
      return [
        {
          id: 'denoise-controls',
          title: '选图与调档（100% 浏览器本地降噪）',
          body: '选择需要去除平涂细纹或颗粒的图片，挑选轻度 / 标准 / 较强档位。所有数学像素运算都在本机浏览器完成，无需上传、零额度消耗。',
          selectors: ['.local-denoise-controls'],
        },
        {
          id: 'denoise-compare',
          title: '左右对比 & 100% 像素细看',
          body: '处理完成后可在右侧对比原图与降噪结果，勾选「100% 像素查看」检查线稿与色块细节，满意后直接下载无损 PNG。',
          selectors: ['.local-denoise-workspace'],
        },
        {
          id: 'denoise-replay',
          title: '反复调档不叠加损伤',
          body: '每次切换强度都会重新基于原图计算，不会越磨越糊；以后随时点右上角灯泡可重播本页说明。',
          selectors: ['#studio-tour-trigger'],
        },
      ];

    case 'gallery':
      return [
        {
          id: 'gallery-browse',
          title: '浏览大家保存的精彩作品',
          body: '这里汇总了社区保存的影画、海报、表情包与自由创作作品；点击图片右上角放大按钮可查看高清原图，你保存的作品也可随时删除。',
          selectors: ['.studio-page[aria-label="画廊"] section.glass', '.studio-page-intro'],
        },
        {
          id: 'gallery-inpaint',
          title: '看中好图？支持局部编辑或拼图',
          body: '画廊作品会自动进入「美图拼图」图池；点左下角「编辑图片」按钮还可以选中画廊图片进入涂抹重绘，完成后下载或另存到画廊。',
          selectors: ['.studio-edit-button', '.studio-page-intro'],
        },
        {
          id: 'gallery-replay',
          title: '轮到你的角色登场',
          body: '点右上角「自由创作」或切回「角色工坊」创作新图并保存到画廊；随时点灯泡可重看引导。',
          selectors: ['.studio-nav-create', '#studio-tour-trigger'],
        },
      ];

    case 'prompts':
      return [
        {
          id: 'prompts-search',
          title: '按关键词或分类查找灵感',
          body: '输入关键词搜索标题与提示词内容，或用右侧分类按钮快速筛选场景、角色与画风灵感。',
          selectors: ['#prompt-gallery-search'],
        },
        {
          id: 'prompts-use',
          title: '一键带入自由创作草稿',
          body: '看到喜欢的提示词，点卡片右下角「使用提示词」就会自动唤出自由创作窗口并填入输入框（已有草稿会先弹窗确认）。',
          selectors: ['#prompt-gallery'],
        },
        {
          id: 'prompts-share',
          title: '也可以分享你的好提示词',
          body: '在「自由创作」发送精彩提示词后，点击分享按钮即可发布到这里供大家参考；随时点右上角灯泡重播本页引导。',
          selectors: ['.studio-nav-create', '#studio-tour-trigger'],
        },
      ];

    case 'free-create':
      return [
        {
          id: 'fc-sessions',
          title: '多会话并发 & 随时收起不丢进度',
          body: '点「新建」可同时开多个独立会话（最多 2 个任务并发生成），支持收窄窗口边看网页边等图；收起窗口后会话会自动保留。',
          selectors: ['[data-tour="free-create-header"]', '#free-create-window'],
        },
        {
          id: 'fc-batch',
          title: '批量复用：固定角色 / 固定背景',
          body: '展开「批量复用」可开启「固定角色换画面」或「固定背景换角色」，一份共用素材搭配最多 16 张逐项素材分别出图。',
          selectors: ['[data-tour="free-create-batch"]', '#free-create-window'],
        },
        {
          id: 'fc-composer',
          title: '参考图、画幅、动图与连续改图',
          body: '点左侧「+」添加参考图，可调画幅比例、张数或切换 GIF 动图，输入说明按 Enter 发送；出图后点「以此继续」即可连续迭代修改。',
          selectors: ['[data-tour="free-create-composer"]', '#free-create-window'],
        },
        {
          id: 'fc-replay',
          title: '没灵感？去提示词画廊挑现成模板',
          body: '底部可一键跳转提示词画廊套用灵感；以后想重看自由创作引导，随时点窗口右上角灯泡按钮即可！',
          selectors: ['#free-create-tour-trigger', '[data-tour="free-create-header"]'],
        },
      ];
  }
}

export function computeTourGeometry(
  viewport: { width: number; height: number },
  target: TourRect | null,
  cardSize: { width: number; height: number },
  options?: { margin?: number; gap?: number; pad?: number },
): TourPlacementResult {
  const vw = Math.max(240, viewport.width || 1280);
  const vh = Math.max(240, viewport.height || 800);
  const margin = options?.margin ?? 16;
  const gap = options?.gap ?? 12;
  const pad = options?.pad ?? 6;
  const cw = Math.min(cardSize.width || 360, Math.max(220, vw - margin * 2));
  const ch = Math.min(cardSize.height || 220, Math.max(140, vh - margin * 2));

  if (!target || target.width <= 1 || target.height <= 1) {
    return {
      spot: null,
      card: {
        left: Math.max(margin, Math.round((vw - cw) / 2)),
        top: Math.max(margin, Math.round((vh - ch) / 2)),
      },
    };
  }

  const sLeft = Math.max(4, Math.round(target.left - pad));
  const sTop = Math.max(4, Math.round(target.top - pad));
  const sRight = Math.min(vw - 4, Math.round(target.right + pad));
  const sBottom = Math.min(vh - 4, Math.round(target.bottom + pad));
  const sWidth = Math.max(24, sRight - sLeft);
  const sHeight = Math.max(24, sBottom - sTop);

  let left = sLeft;
  if (left + cw > vw - margin) left = sRight - cw;
  left = Math.max(margin, Math.min(vw - cw - margin, Math.round(left)));

  let top: number;
  if (sBottom + gap + ch <= vh - margin) {
    top = sBottom + gap;
  } else if (sTop - gap - ch >= margin) {
    top = sTop - gap - ch;
  } else if (sRight + gap + cw <= vw - margin) {
    left = sRight + gap;
    top = Math.max(margin, Math.min(vh - ch - margin, sTop));
  } else if (sLeft - gap - cw >= margin) {
    left = sLeft - gap - cw;
    top = Math.max(margin, Math.min(vh - ch - margin, sTop));
  } else {
    top = Math.max(margin, Math.min(vh - ch - margin, vh - ch - margin));
  }

  return {
    spot: { left: sLeft, top: sTop, width: sWidth, height: sHeight },
    card: {
      left: Math.max(margin, Math.min(vw - cw - margin, Math.round(left))),
      top: Math.max(margin, Math.min(vh - ch - margin, Math.round(top))),
    },
  };
}
