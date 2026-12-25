import JSZip from 'jszip';
import { FileInfo, Song } from '../types';
import { Settings } from '../defaultSettings';
import { ghRaw } from '../utils/sources';
import { getExtraChart, getExtraCharts } from '../extraCharts';
import { hasPerDifficultyIllustrations, ILLUSTRATION_DIFFICULTIES } from '../utils/resourceUrls';
import { OfficialChart, officialToRpe } from '../utils/chartConverter';
import { resourceFetch, setGithubToken } from '../utils/githubAuth';
import type { ExportProgress } from '../utils/exportProgress';

// Define message types for type safety
export type ExportMessage =
    | { type: 'exportAllAssets'; files: FileInfo[]; selectedSong: Song; githubToken?: string }
    | { type: 'exportChart'; files: FileInfo[]; selectedSong: Song; selectedDifficulty: string | null; difficulties?: string[]; settings: Settings; githubToken?: string }
    | { type: 'exportBulkAssets'; songs: Song[]; delaySeconds: number; difficultyScope?: string[] | null; packaging?: 'per-difficulty' | 'raw'; settings?: Settings; githubToken?: string };

export type WorkerResponse =
    | { type: 'progress'; progress: number; detail: ExportProgress }
    | { type: 'bulkProgress'; currentFile: string; action: 'Downloading' | 'Zipping' | 'Waiting'; songsLeft: number; percent?: number; speed?: number; loaded?: number; total?: number }
    | { type: 'complete'; blob: Blob; fileName: string; chartId?: string; failedFiles?: FailedFile[] }
    | { type: 'error'; error: string };

/** 单个文件下载失败的记录，供调用方提示与重试 */
export interface FailedFile {
    songId: string;
    songName: string;
    fileType: string;
    url: string;
}

const ctx: Worker = self as unknown as Worker;

ctx.onmessage = async (event: MessageEvent<ExportMessage>) => {
    const { type } = event.data;
    // Worker 是独立模块实例，token 必须随消息传进来再注入（与上游一致）。
    setGithubToken(event.data.githubToken ?? '');

    try {
        if (type === 'exportAllAssets') {
            await handleExportAllAssets(event.data.files, event.data.selectedSong);
        } else if (type === 'exportChart') {
            await handleExportChart(
                event.data.files,
                event.data.selectedSong,
                event.data.selectedDifficulty,
                event.data.settings,
                event.data.difficulties
            );
        } else if (type === 'exportBulkAssets') {
            await handleExportBulkAssets(
                event.data.songs,
                event.data.delaySeconds,
                event.data.difficultyScope ?? null,
                event.data.packaging ?? 'per-difficulty',
                event.data.settings ?? DEFAULT_SETTINGS
            );
        }
    } catch (error) {
        ctx.postMessage({ type: 'error', error: error instanceof Error ? error.message : String(error) });
    }
};


const ALL_DIFFS = ['EZ', 'HD', 'IN', 'AT'];

/** 调用方漏传设置时的兜底值，保证批量导出不至于直接报错 */
const DEFAULT_SETTINGS: Settings = {
    useZipFormat: false,
    includeInfoYml: true,
    disableDiscordNotifications: true,
    exportIllustrationType: 'full',
    chartFormatConversion: 'none',
    chartEasingFitting: true,
    useNewUi: false,
    advancedInfo: false,
    githubToken: '',
    newUiAudioPreview: false,
    newUiAutoplayAudio: true,
    newUiAudioVolume: 1,
    newUiLoopAudio: false,
    newUiBlur: true,
    newUiBackgroundParallax: true,
    newUiShowVisualizer: false,
    newUiVisualizerColor: 'gray',
    newUiVisualizerHeight: 60,
    newUiVisualizerOpacity: 60,
    newUiSongSpecificEffects: false,
    bulkDownloadMode: false,
    shareCardEnabled: false,
    shareCardBpm: false,
    shareCardJudgeLines: false,
    shareCardDuration: false,
    shareCardNoteCounts: false,
};

// ================= 流式下载与速度统计 =================

/** 最近 1.2 秒滑动窗口内的字节速率，避免瞬时抖动 */
class SpeedMeter {
    private samples: { time: number; bytes: number }[] = [];
    private smoothed = 0;
    private readonly windowMs = 1200;

    add(bytes: number) {
        if (bytes <= 0) return;
        const now = performance.now();
        this.samples.push({ time: now, bytes });
        this.prune(now);
    }

    speed(): number {
        const now = performance.now();
        this.prune(now);
        if (this.samples.length === 0 || now - this.samples[0].time < 120) {
            return this.smoothed;
        }
        const total = this.samples.reduce((sum, s) => sum + s.bytes, 0);
        const elapsed = (now - this.samples[0].time) / 1000;
        const instant = elapsed > 0 ? total / elapsed : 0;
        this.smoothed = this.smoothed > 0 ? this.smoothed * 0.35 + instant * 0.65 : instant;
        return this.smoothed;
    }

    private prune(now: number) {
        const cutoff = now - this.windowMs;
        while (this.samples.length > 0 && this.samples[0].time < cutoff) {
            this.samples.shift();
        }
    }
}

const RAW_HEADS = 'https://raw.githubusercontent.com/7aGiven/Phigros_Resource/refs/heads/';

/**
 * 把任意加速源 URL 还原为 <branch>/<path>，再展开成多条线路。
 * 某些 CDN / 代理对个别文件（尤其是含日文、`&`、空格等字符的 ID）会漏同步或直接 404，
 * 上游用固定单一线路时用户还能手动切源，本站若只认当前源就会出现「部分歌曲下不了」。
 * 回退链：当前源 → GitHub 直连 → jsDelivr → jsDelivr Gcore。
 */
function fallbackUrls(url: string): string[] {
    let rest: string | null = null;
    const raw = url.match(/^https:\/\/raw\.githubusercontent\.com\/7aGiven\/Phigros_Resource\/refs\/heads\/(.+)$/);
    const cdn = url.match(/^https:\/\/(?:cdn|gcore)\.jsdelivr\.net\/gh\/7aGiven\/Phigros_Resource@([^/]+)\/(.+)$/);
    const proxy = url.match(/^https:\/\/(?:ghproxy\.net|gh-proxy\.com|ghfast\.top)\/(https:\/\/raw\.githubusercontent\.com\/.+)$/);
    if (raw) rest = raw[1];
    else if (cdn) rest = `${cdn[1]}/${cdn[2]}`;
    else if (proxy) return fallbackUrls(proxy[1]);
    if (!rest) return [url];

    const slash = rest.indexOf('/');
    if (slash < 0) return [url];
    const branch = rest.slice(0, slash);
    const path = rest.slice(slash + 1);
    return [...new Set([
        url,
        RAW_HEADS + rest,
        `https://cdn.jsdelivr.net/gh/7aGiven/Phigros_Resource@${branch}/${path}`,
        `https://gcore.jsdelivr.net/gh/7aGiven/Phigros_Resource@${branch}/${path}`,
    ])];
}

/** 以 ReadableStream 逐块读取响应，实时回报本次读取的字节数与响应声明的总长度 */
async function fetchBlobWithProgress(
    url: string,
    onBytes?: (delta: number, contentLength: number) => void
): Promise<Blob> {
    // 依次尝试各条线路，直到拿到一个 2xx 响应；读流阶段失败不再回退，避免进度重复计数
    let res: Response | null = null;
    let lastError: unknown = null;
    for (const candidate of fallbackUrls(url)) {
        try {
            const attempt = await resourceFetch(candidate, { referrerPolicy: 'no-referrer' });
            if (!attempt.ok) {
                lastError = new Error(`Failed to fetch ${candidate}: ${attempt.statusText}`);
                continue;
            }
            res = attempt;
            break;
        } catch (error) {
            lastError = error;
        }
    }
    if (!res) {
        throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${url}`);
    }

    const contentLength = Math.max(0, Number(res.headers.get('content-length')) || 0);
    const reader = res.body?.getReader();
    if (!reader) {
        const blob = await res.blob();
        onBytes?.(blob.size, contentLength || blob.size);
        return blob;
    }

    const chunks: Uint8Array[] = [];
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
                chunks.push(value);
                onBytes?.(value.byteLength, contentLength);
            }
        }
    } finally {
        reader.releaseLock();
    }
    return new Blob(chunks as BlobPart[], { type: res.headers.get('content-type') || '' });
}

/** 合并节流上报与速度计算，避免高频 postMessage 拖慢主线程 */
class ProgressReporter {
    private meter = new SpeedMeter();
    private lastSent = 0;
    private readonly intervalMs = 70;

    constructor(private emit: (detail: ExportProgress) => void) {}

    bytes(delta: number) {
        this.meter.add(delta);
    }

    get speed() {
        return this.meter.speed();
    }

    send(detail: Omit<ExportProgress, 'speed'>, force = false) {
        const now = performance.now();
        if (!force && now - this.lastSent < this.intervalMs) return;
        this.lastSent = now;
        this.emit({
            ...detail,
            speed: detail.phase === 'downloading' ? this.meter.speed() : 0,
        });
    }
}

function emitProgress(detail: ExportProgress) {
    ctx.postMessage({
        type: 'progress',
        progress: Math.round(detail.percent),
        detail,
    });
}

/**
 * 跟踪一组文件的并发下载：按文件完成度与 Content-Length 折算进度，
 * 即使上游不返回 Content-Length（GitHub contents API 常见）也能随文件完成平滑推进。
 */
interface ByteStats {
    loaded: number;
    total: number;
}

class DownloadBatch {
    private loaded: number[];
    private totals: number[];
    private completed: boolean[];
    private doneCount = 0;
    private ownStats: ByteStats = { loaded: 0, total: 0 };

    constructor(
        private count: number,
        private reporter: ProgressReporter,
        private basePercent: number,
        private spanPercent: number,
        private label = '个文件',
        /** 跨阶段共享累计流量，避免全难度导出时字节数回退 */
        private sharedStats?: ByteStats,
        private stepOverride?: string
    ) {
        this.loaded = new Array(count).fill(0);
        this.totals = new Array(count).fill(0);
        this.completed = new Array(count).fill(false);
    }

    private get stats(): ByteStats {
        return this.sharedStats ?? this.ownStats;
    }

    get loadedBytes() {
        return this.stats.loaded;
    }

    get totalBytes() {
        return this.stats.total;
    }

    download(index: number, url: string, name: string): Promise<Blob> {
        return fetchBlobWithProgress(url, (delta, contentLength) => {
            this.loaded[index] += delta;
            this.stats.loaded += delta;
            if (contentLength > 0 && !this.totals[index]) {
                this.totals[index] = contentLength;
                this.stats.total += contentLength;
            }
            this.reporter.bytes(delta);
            this.report(name, index);
        }).then(blob => {
            this.completed[index] = true;
            this.doneCount++;
            this.report(name, index, true);
            return blob;
        });
    }

    report(name: string, index: number, force = false) {
        const fraction = this.loaded.reduce((sum, bytes, i) => {
            if (this.completed[i]) return sum + 1;
            return sum + (this.totals[i] ? Math.min(0.99, bytes / this.totals[i]) : 0);
        }, 0) / Math.max(1, this.count);
        this.reporter.send({
            phase: 'downloading',
            percent: this.basePercent + fraction * this.spanPercent,
            loaded: this.loadedBytes,
            total: this.totalBytes,
            currentFile: name,
            step: this.stepOverride ?? `${Math.min(this.doneCount, this.count)} / ${this.count} ${this.label}`,
        }, force);
    }
}

/**
 * 判断某难度是否真实存在。
 * difficulty.tsv 里缺列、空串、—、-、?、∅ 都算「没有」；0 也不算有效定数。
 */
function hasDifficulty(song: Song, diff: string): boolean {
    const raw = song.difficulties?.[diff as keyof NonNullable<Song['difficulties']>];
    if (!raw) return false;
    const v = String(raw).trim();
    if (!v || v === '—' || v === '-' || v === '?' || v === '∅') return false;
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0;
}

/**
 * 该曲目实际拥有的难度列表。
 * 难度表整份缺失时退回全 4 个 —— 拿不到数据就照旧靠 404 兜底，
 * 总比一首歌一个谱面都不下要好。
 */
function actualDifficulties(song: Song): string[] {
    const has = ALL_DIFFS.filter(d => hasDifficulty(song, d));
    return has.length > 0 ? has : [...ALL_DIFFS];
}

/** 按用户指定的范围收窄：没指定或指定了空数组就用曲目实际拥有的 */
function resolveDifficulties(song: Song, scope: string[] | null): string[] {
    // 上游批量下载会把 getExtraCharts() 的额外谱面（如 SP）一并纳入，
    // 本站原先只认 EZ/HD/IN/AT，导致带 SP 谱面的歌曲批量下载时整份谱面缺失。
    const extras = getExtraCharts(song.id).map(extra => extra.difficulty);
    const available = [...new Set([...actualDifficulties(song), ...extras])];
    if (!scope || scope.length === 0) return available;
    const all = [...new Set([...ALL_DIFFS, ...extras])];
    const picked = all.filter(d => scope.includes(d) && available.includes(d));
    // 用户勾的难度这首歌一个都没有时，退回实际拥有的，避免导出空包
    return picked.length > 0 ? picked : available;
}

const handleExportAllAssets = async (files: FileInfo[], selectedSong: Song) => {
    const reporter = new ProgressReporter(emitProgress);
    const zip = new JSZip();
    const chartsFolder = zip.folder('charts');
    if (!chartsFolder) throw new Error("Could not create 'charts' folder in zip.");

    const batch = new DownloadBatch(files.length, reporter, 0, 75);
    reporter.send({
        phase: 'preparing', percent: 0, loaded: 0, total: 0,
        currentFile: '正在准备资源…', step: `0 / ${files.length} 个文件`,
    }, true);

    const blobs = await Promise.all(files.map((file, index) =>
        batch.download(index, file.url, file.name || file.type)
    ));

    blobs.forEach((blob, index) => {
        const fileInfo = files[index];
        if (fileInfo.type === 'Illustration') {
            zip.file('illustration.png', blob);
        } else if (/^Illustration \((EZ|HD|IN|AT)\)$/.test(fileInfo.type)) {
            // 与上游一致：按难度分曲绘的歌曲要逐张导出，否则「导出全部资源」会缺曲绘
            const diff = fileInfo.type.match(/\((EZ|HD|IN|AT)\)/)?.[1];
            if (diff) zip.file(`illustration_${diff}.png`, blob);
        } else if (fileInfo.type === 'Audio') {
            zip.file('music.ogg', blob);
        } else if (fileInfo.type.startsWith('Chart')) {
            chartsFolder.file(fileInfo.name, blob);
        }
    });

    const zipBlob = await zip.generateAsync({ type: 'blob' }, (metadata) => {
        reporter.send({
            phase: 'zipping',
            percent: 75 + metadata.percent * 0.25,
            loaded: batch.loadedBytes,
            total: batch.totalBytes,
            currentFile: '正在打包全部资源…',
        }, true);
    });

    const safeSongName = selectedSong.name.replace(/\s/g, '_').replace(/[<>:"/\\|?*]/g, '');
    const fileName = `${safeSongName}_all-assets.zip`;

    ctx.postMessage({ type: 'complete', blob: zipBlob, fileName });
};

/** 难度的显示定数：优先 difficulty.tsv，其次额外谱面；非数字（SP 的 "?"）原样保留 */
function levelLabelFor(song: Song, difficulty: string): string {
    const raw = song.difficulties?.[difficulty as keyof NonNullable<Song['difficulties']>]
        ?? getExtraChart(song.id, difficulty)?.level
        ?? '0';
    const n = parseFloat(String(raw));
    return Number.isFinite(n) ? String(Math.floor(n)) : String(raw);
}

/**
 * 按设置挑选曲绘文件，与单难度/批量导出共用。
 * 顺序与上游 handleExportChart 一致：模糊图 → 当前难度的专属曲绘 → 原图 → 任意曲绘。
 * 上游的按难度曲绘优先级是关键：像 What do you want more than a Happy ending?
 * 这类歌只有 `_EZ/_HD/_IN/_AT.png`，随便取第一个 Illustration 会拿错难度甚至拿到 404。
 */
function pickIllustration(
    files: FileInfo[],
    settings: Settings,
    selectedDifficulty?: string | null
): FileInfo | undefined {
    if (settings.exportIllustrationType === 'blur') {
        const blur = files.find(f => f.type === 'Illustration (Blur)');
        if (blur) return blur;
    }
    if (selectedDifficulty) {
        const perDiff = files.find(f => f.type === `Illustration (${selectedDifficulty})`);
        if (perDiff) return perDiff;
    }
    return files.find(f => f.type === 'Illustration')
        || files.find(f => f.type.startsWith('Illustration'));
}

/**
 * 用现成的 blob 组装一个谱面包（.pez / .zip）。
 * 单曲导出与批量导出共用：批量场景下资源只下载一次，再复用给每个难度，
 * 避免同一个音频被重复请求 4 遍。
 */
async function composeChartZip(
    selectedSong: Song,
    selectedDifficulty: string,
    chartBlob: Blob,
    illustrationBlob: Blob,
    audioBlob: Blob,
    settings: Settings,
    onZipProgress?: (percent: number) => void
): Promise<{ blob: Blob; fileName: string; chartId: string }> {
    const chartId = Math.floor(1000000000000000 + Math.random() * 9000000000000000).toString();
    const charter = selectedSong.charters[selectedDifficulty as keyof typeof selectedSong.charters] || 'Pigeon Games';

    // Difficulty Processing
    // 与上游一致：额外谱面（SP 等）不在 difficulty.tsv 里，定数要去 extraCharts 取；
    // 非数字定数（例如 SP 的 "?"）用 0 作为数值，但 Level 标签保留原文，避免出现 "Lv.NaN"。
    const diffKey = selectedDifficulty as keyof typeof selectedSong.difficulties;
    let difficultyValStr = selectedSong.difficulties?.[diffKey]
        ?? getExtraChart(selectedSong.id, selectedDifficulty)?.level;

    // Default to 0 if missing or if difficulty is not one of EZ/HD/IN/AT
    if (!difficultyValStr) {
        difficultyValStr = '0';
    }

    const parsedDifficulty = parseFloat(difficultyValStr);
    const difficultyVal = Number.isFinite(parsedDifficulty) ? parsedDifficulty : 0;
    const levelLabel = Number.isFinite(parsedDifficulty) ? String(Math.floor(parsedDifficulty)) : difficultyValStr;
    const levelString = `${selectedDifficulty} Lv.${levelLabel}`;

    const infoTemplate = `#
Name: {SONG_NAME}
Path: {CHART_ID}
Song: {CHART_ID}.ogg
Picture: {CHART_ID}.png
Chart: {CHART_ID}.json
Level: {LEVEL_STRING}
Composer: {COMPOSER}
Charter: {CHARTER}`;

    const infoContent = infoTemplate
        .replace(/{CHART_ID}/g, chartId)
        .replace('{SONG_NAME}', selectedSong.name)
        .replace('{LEVEL_STRING}', levelString)
        .replace('{COMPOSER}', selectedSong.composer)
        .replace('{CHARTER}', charter);

    // 与上游一致：可选把官方谱面 JSON 转成 RPE 格式。
    // 只影响谱面包里的 JSON，单文件下载的谱面保持原格式。
    const convertToRpe = settings.chartFormatConversion === 'rpe';
    let chartData: Blob | string = chartBlob;
    if (convertToRpe) {
        const official: OfficialChart = JSON.parse(await chartBlob.text());
        chartData = JSON.stringify(officialToRpe(official, {
            name: selectedSong.name,
            level: levelString,
            charter,
            composer: selectedSong.composer,
            song: `${chartId}.ogg`,
            background: `${chartId}.png`,
            id: chartId,
        }, { easingFitting: settings.chartEasingFitting }));
    }

    const zip = new JSZip();
    zip.file("info.txt", infoContent);
    zip.file(`${chartId}.json`, chartData);
    zip.file(`${chartId}.png`, illustrationBlob);
    zip.file(`${chartId}.ogg`, audioBlob);

    if (settings.includeInfoYml) {
        const now = new Date();
        const day = String(now.getDate()).padStart(2, '0');
        const month = String(now.getMonth() + 1).padStart(2, '0');
        const year = now.getFullYear();
        const dateStr = `${day}/${month}/${year}`;

         const ymlContent = `name: ${JSON.stringify(selectedSong.name)}
difficulty: ${difficultyVal}
level: ${JSON.stringify(levelString)}
charter: ${JSON.stringify(charter)}
composer: ${JSON.stringify(selectedSong.composer)}
illustrator: "Phigros"
chart: "${chartId}.json"
format: ${convertToRpe ? '"rpe"' : 'null'}
music: "${chartId}.ogg"
illustration: "${chartId}.png"
unlockVideo: null
previewStart: 0.0
previewEnd: 20.0
aspectRatio: 1.7777778
backgroundDim: 0.6
lineLength: 6.0
offset: 0.0
tip: null
tags: []
intro: "Phigros Chart Downloader - ${dateStr}" 
holdPartialCover: false
created: null
updated: null
chartUpdated: null`;
        zip.file("info.yml", ymlContent);
    }

    const zipBlob = await zip.generateAsync({ type: 'blob' }, (metadata) => {
        onZipProgress?.(metadata.percent);
    });
    const fileExtension = chartExt(settings);
    const safeSongName = selectedSong.name.replace(/\s/g, '_').replace(/[<>:"/\\|?*]/g, '');
    const fileName = `${safeSongName}_${selectedDifficulty}.${fileExtension}`;

    return { blob: zipBlob, fileName, chartId };
}

/** 谱面包的文件扩展名，统一走这里避免两处不一致 */
function chartExt(settings: Settings): string {
    return settings.useZipFormat ? 'zip' : 'pez';
}

/**
 * 导出谱面。
 * - selectedDifficulty 有值 → 导出那一个难度（原来的行为）
 * - 为 null → 导出这首歌的全部难度，每个难度一个 .pez / .zip，
 *   再统一塞进一个压缩包里，解压后逐个导入即可
 * 曲绘与音频在全难度模式下只下载一次并复用，进度与速度按阶段实时上报。
 */
const handleExportChart = async (
    files: FileInfo[],
    selectedSong: Song,
    selectedDifficulty: string | null,
    settings: Settings,
    difficulties?: string[]
) => {
    const reporter = new ProgressReporter(emitProgress);
    const audioFile = files.find(f => f.type === 'Audio');
    const safeSongName = selectedSong.name.replace(/\s/g, '_').replace(/[<>:"/\\|?*]/g, '');

    // 指定难度：走单文件导出
    if (selectedDifficulty) {
        const illuFile = pickIllustration(files, settings, selectedDifficulty);
        const chartFile = files.find(f => f.type === `Chart (${selectedDifficulty})`);
        if (!chartFile || !illuFile || !audioFile) {
            throw new Error('Could not find all required files (chart, illustration, audio) for export.');
        }
        const tasks = [
            { url: chartFile.url, label: `谱面 ${selectedDifficulty}` },
            { url: illuFile.url, label: '曲绘' },
            { url: audioFile.url, label: '音频' },
        ];
        const batch = new DownloadBatch(tasks.length, reporter, 0, 75);
        reporter.send({
            phase: 'preparing', percent: 0, loaded: 0, total: 0,
            currentFile: `正在准备 [${selectedDifficulty}] 资源…`,
            step: `0 / ${tasks.length} 个文件`,
        }, true);
        const [chartBlob, illustrationBlob, audioBlob] = await Promise.all(
            tasks.map((t, i) => batch.download(i, t.url, t.label))
        );
        const { blob, fileName, chartId } = await composeChartZip(
            selectedSong, selectedDifficulty, chartBlob, illustrationBlob, audioBlob, settings,
            (zipPercent) => reporter.send({
                phase: 'zipping',
                percent: 75 + zipPercent * 0.25,
                loaded: batch.loadedBytes,
                total: batch.totalBytes,
                currentFile: `正在打包 [${selectedDifficulty}] …`,
                step: `${selectedDifficulty} Lv.${levelLabelFor(selectedSong, selectedDifficulty)}`,
            }, true)
        );
        ctx.postMessage({ type: 'complete', blob, fileName, chartId });
        return;
    }

    // 未指定：导出全部难度
    const targets = (difficulties && difficulties.length > 0)
        ? difficulties
        : actualDifficulties(selectedSong);

    if (targets.length === 0) {
        throw new Error('该曲目没有任何可用难度。');
    }

    reporter.send({
        phase: 'preparing', percent: 0, loaded: 0, total: 0,
        currentFile: '正在准备共享资源…',
        step: `0 / ${targets.length} 个难度`,
    }, true);

    // 共享资源（曲绘 + 音频）只下载一次。GitHub contents API 不返回 Content-Length，
    // 因此 0~15% 按文件完成度推进。
    // 上游会按当前难度挑曲绘，全难度导出也必须如此：按难度分曲绘的歌曲
    // （_EZ/_HD/_IN/_AT）每个难度要用自己的那张，不能四个包共用第一张。
    const stats: ByteStats = { loaded: 0, total: 0 };
    const illustrationPool = new Map<string, Blob>();
    let audioBlobShared: Blob | undefined;
    const illuByDiff = new Map<string, FileInfo | undefined>();
    for (const diff of targets) {
        illuByDiff.set(diff, pickIllustration(files, settings, diff));
    }
    const sharedTasks: { key: string; url: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const f of illuByDiff.values()) {
        if (f && !seen.has(f.url)) {
            seen.add(f.url);
            sharedTasks.push({ key: `illu:${f.url}`, url: f.url, label: `曲绘 ${f.type.replace('Illustration ', '')}` });
        }
    }
    if (audioFile) sharedTasks.push({ key: 'audio', url: audioFile.url, label: '音频' });
    if (sharedTasks.length > 0) {
        const sharedBatch = new DownloadBatch(sharedTasks.length, reporter, 0, 15, '个共享文件', stats);
        await Promise.all(sharedTasks.map((t, i) =>
            sharedBatch.download(i, t.url, t.label)
                .then(blob => {
                    if (t.key === 'audio') audioBlobShared = blob;
                    else illustrationPool.set(t.key.slice(5), blob);
                })
                .catch(() => {})
        ));
    }

    const outer = new JSZip();
    const produced: string[] = [];
    const perDiffSpan = 75 / targets.length;

    for (let i = 0; i < targets.length; i++) {
        const diff = targets[i];
        const diffBase = 15 + i * perDiffSpan;
        const chartFile = files.find(f => f.type === `Chart (${diff})`);
        const perDiffIllu = illuByDiff.get(diff);
        const illustrationBlob = perDiffIllu ? illustrationPool.get(perDiffIllu.url) : undefined;
        if (!chartFile || !illustrationBlob || !audioBlobShared) {
            console.warn(`[exportChart] 难度 ${diff} 缺少必要资源，跳过。`);
            continue;
        }
        try {
            const chartBatch = new DownloadBatch(
                1, reporter, diffBase, perDiffSpan * 0.6, '个难度', stats,
                `${i + 1} / ${targets.length} 个难度`
            );
            const chartBlob = await chartBatch.download(0, chartFile.url, `谱面 ${diff}`);
            const { blob, fileName } = await composeChartZip(
                selectedSong, diff, chartBlob, illustrationBlob, audioBlobShared, settings,
                (zipPercent) => reporter.send({
                    phase: 'zipping',
                    percent: diffBase + perDiffSpan * (0.6 + zipPercent * 0.004),
                    loaded: chartBatch.loadedBytes,
                    total: chartBatch.totalBytes,
                    currentFile: `正在打包 [${diff}] …`,
                    step: `${i + 1} / ${targets.length} 个难度`,
                }, true)
            );
            outer.file(fileName, blob);
            produced.push(diff);
        } catch (e) {
            // 某个难度缺曲绘/音频时整首会失败；这里跳过它，别让一个难度拖垮全部
            console.warn(`[exportChart] 难度 ${diff} 导出失败：`, e);
        }
    }

    if (produced.length === 0) {
        throw new Error('所有难度都导出失败，请检查该曲目的资源是否完整。');
    }

    const blob = await outer.generateAsync({ type: 'blob' }, (metadata) => {
        // 压缩阶段占总进度的后 10%
        reporter.send({
            phase: 'zipping',
            percent: 90 + metadata.percent * 0.1,
            loaded: stats.loaded,
            total: stats.total,
            currentFile: '正在打包全部难度…',
            step: `${produced.length} / ${targets.length} 个难度`,
        }, true);
    });

    ctx.postMessage({
        type: 'complete',
        blob,
        fileName: `${safeSongName}_all-difficulties.zip`,
        chartId: produced.join(','),
    });
};

/**
 * 批量导出。
 *
 * 包结构（默认）：
 *   曲名/
 *   ├── 曲名_EZ.pez
 *   ├── 曲名_HD.pez
 *   └── 曲名_IN.pez
 *
 * 即每个难度一个可直接导入 Phira 的谱面包，而不是散装的资源文件。
 * 代价是同一份曲绘/音频会在每个难度的包里各存一份，体积会变大；
 * 想省体积可以切到 'raw' 模式（资源只存一份 + charts/*.json）。
 *
 * 资源每首歌只下载一次，再复用给所有难度，请求数不会因为打包方式而增加。
 */
const handleExportBulkAssets = async (
    songs: Song[],
    delaySeconds: number,
    difficultyScope: string[] | null,
    packaging: 'per-difficulty' | 'raw',
    settings: Settings
) => {
    const zip = new JSZip();
    const failedFiles: FailedFile[] = [];
    const meter = new SpeedMeter();
    let loadedBytes = 0;
    let totalBytes = 0;

    let lastReport = 0;
    const report = (msg: string, action: 'Downloading' | 'Waiting' | 'Zipping', left: number, force = false) => {
        if (action === 'Downloading' && !force) {
            const now = performance.now();
            if (now - lastReport < 70) return;
            lastReport = now;
        }
        ctx.postMessage({
            type: 'bulkProgress',
            currentFile: msg,
            action,
            songsLeft: left,
            speed: action === 'Downloading' ? meter.speed() : 0,
            loaded: loadedBytes,
            total: totalBytes,
        });
    };

    /** 下载一个文件，失败记进 failedFiles 并返回 null */
    const tryFetch = async (url: string, song: Song, label: string): Promise<Blob | null> => {
        try {
            return await fetchBlobWithProgress(url, (delta, contentLength) => {
                loadedBytes += delta;
                if (contentLength > 0) totalBytes += contentLength;
                meter.add(delta);
                report(`${song.name} - ${label}`, 'Downloading', 0);
            });
        } catch {
            failedFiles.push({ songId: song.id, songName: song.name, fileType: label, url });
            return null;
        }
    };

    for (let i = 0; i < songs.length; i++) {
        const song = songs[i];
        const safeName = song.name.replace(/\s/g, '_').replace(/[<>:"/\\|?*]/g, '');
        const folder = zip.folder(safeName);
        if (!folder) continue;
        const songId = song.id;
        const left = songs.length - i;

        // 只抓这首歌真实拥有的难度：全库 320 首里 271 首没有 AT，
        // 盲目试 4 个等于每轮多打 271 次必然 404 的请求，既慢又污染失败清单
        const difficulties = resolveDifficulties(song, difficultyScope);

        // ---- 共享资源：每首歌只下一次 ----
        // 上游对 hasPerDifficultyIllustrations() 的歌曲会额外抓 `_<diff>.png`，
        // 本站原先只认 `illustration/<id>.png`，这类歌必然拿不到曲绘，
        // 批量下载只能退化成裸 JSON —— 正是「部分歌曲上游能下、本站不能下」的一类。
        const illustrationByDiff = new Map<string, Blob>();
        let illustration: Blob | null = null;
        if (hasPerDifficultyIllustrations(songId)) {
            for (const diff of ILLUSTRATION_DIFFICULTIES) {
                report(`${song.name} - 曲绘（${diff}）`, 'Downloading', left, true);
                const blob = await tryFetch(
                    ghRaw(`7aGiven/Phigros_Resource/refs/heads/illustration/${songId}_${diff}.png`),
                    song, `Illustration (${diff})`
                );
                if (blob) illustrationByDiff.set(diff, blob);
            }
            illustration = illustrationByDiff.get('AT')
                ?? illustrationByDiff.values().next().value
                ?? null;
        } else {
            report(`${song.name} - 曲绘`, 'Downloading', left, true);
            illustration = await tryFetch(
                ghRaw(`7aGiven/Phigros_Resource/refs/heads/illustration/${songId}.png`),
                song, 'Illustration'
            );
        }

        report(`${song.name} - 音频`, 'Downloading', left, true);
        const audioUrl = ghRaw(`7aGiven/Phigros_Resource/refs/heads/music/${songId}.ogg`);
        const audio = await tryFetch(audioUrl, song, 'Audio');

        if (packaging === 'raw') {
            // 旧格式：资源平铺 + charts/ 目录放谱面 JSON，体积最小
            if (illustration) folder.file('illustration.png', illustration);
            if (audio) folder.file('music.ogg', audio);
            for (const [diff, blob] of illustrationByDiff) {
                folder.file(`illustration_${diff}.png`, blob);
            }

            report(`${song.name} - 曲绘（低清）`, 'Downloading', left, true);
            const low = await tryFetch(
                ghRaw(`7aGiven/Phigros_Resource/refs/heads/illustrationLowRes/${songId}.png`),
                song, 'Illustration (Low-Res)'
            );
            if (low) folder.file('illustration_low.png', low);

            report(`${song.name} - 曲绘（模糊）`, 'Downloading', left, true);
            const blur = await tryFetch(
                ghRaw(`7aGiven/Phigros_Resource/refs/heads/illustrationBlur/${songId}.png`),
                song, 'Illustration (Blur)'
            );
            if (blur) folder.file('illustration_blur.png', blur);

            const chartsFolder = folder.folder('charts');
            for (const diff of difficulties) {
                report(`${song.name} - Chart (${diff})`, 'Downloading', left, true);
                const url = ghRaw(`7aGiven/Phigros_Resource/refs/heads/chart/${songId}.0/${diff}.json`);
                const blob = await tryFetch(url, song, `Chart (${diff})`);
                if (blob && chartsFolder) chartsFolder.file(`${diff}.json`, blob);
            }
        } else {
            // 默认格式：每个难度一个独立的谱面包。
            // 按难度分曲绘的歌曲每个难度用自己的那张；缺曲绘/音频时只让该难度
            // 退回裸 JSON，不影响同曲其它难度，也不让整首歌从压缩包里消失。
            for (const diff of difficulties) {
                report(`${song.name} - Chart (${diff})`, 'Downloading', left, true);
                const url = ghRaw(`7aGiven/Phigros_Resource/refs/heads/chart/${songId}.0/${diff}.json`);
                const chart = await tryFetch(url, song, `Chart (${diff})`);
                if (!chart) continue;
                const diffIllu = illustrationByDiff.get(diff) ?? illustration;
                if (!diffIllu || !audio) {
                    const chartsFolder = folder.folder('charts');
                    if (chartsFolder) chartsFolder.file(`${diff}.json`, chart);
                    continue;
                }
                try {
                    const { blob, fileName } = await composeChartZip(
                        song, diff, chart, diffIllu, audio, settings
                    );
                    folder.file(fileName, blob);
                } catch (e) {
                    // 组装失败也别整批中断，退回裸 JSON 至少还有谱面
                    console.warn(`[bulk] ${song.name} ${diff} 打包失败，退回裸 JSON：`, e);
                    folder.file(`${safeName}_${diff}.json`, chart);
                }
            }
        }

        // Apply delay between songs (except for the last song)
        if (i < songs.length - 1 && delaySeconds > 0) {
            report(`距离下一首歌曲还有 ${delaySeconds} 秒...`, 'Waiting', songs.length - i - 1, true);
            await new Promise(resolve => setTimeout(resolve, delaySeconds * 1000));
        }
    }

    report('所有文件已下载', 'Zipping', 0, true);

    const zipBlob = await zip.generateAsync({ type: 'blob' }, (metadata) => {
        ctx.postMessage({
            type: 'bulkProgress',
            currentFile: '正在压缩...',
            action: 'Zipping',
            songsLeft: 0,
            percent: metadata.percent,
            speed: 0,
            loaded: loadedBytes,
            total: totalBytes,
        });
    });

    ctx.postMessage({ type: 'complete', blob: zipBlob, fileName: 'Phigros_All_Assets.zip', failedFiles });
};
