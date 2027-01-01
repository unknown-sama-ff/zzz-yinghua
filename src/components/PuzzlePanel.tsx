import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import {
  GALLERY_DELETED_EVENT,
  GALLERY_SAVED_EVENT,
  parseGalleryDeletedId,
  parseGallerySavedRow,
  type GalleryRow,
} from '../lib/galleryClient';
import { ROUTE_HASHES } from '../lib/navigation';
import { createPuzzleGalleryPool, loadPuzzleImage, pickPuzzleImage } from '../lib/puzzleGallery';
import { centerPuzzleGroup, createPuzzleGroups, createPuzzlePieces, piecePosition, positionPuzzleGroup, PUZZLE_DIFFICULTIES, puzzleGrid, puzzleGroupGeometry, puzzleLayout, puzzlePiecePath, reflowPuzzleGroups, shuffleSwapPuzzle, snapPuzzleGroup, swapPuzzleGrid, type PuzzleDifficulty, type PuzzleGrid, type PuzzleGroup, type PuzzleLayout, type PuzzlePiece } from '../lib/puzzle';
import { PuzzleReveal } from './PuzzleReveal';
import { createPuzzleAudio, readPuzzleSoundPreference, writePuzzleSoundPreference } from '../lib/puzzleAudio';
import { getPuzzleLayers } from '../lib/puzzleLayers';
import { SwapPuzzleBoard } from './SwapPuzzleBoard';

interface Game {
  row: GalleryRow; src: string; width: number; height: number; layoutWidth: number; layoutHeight: number; roundId: string;
  grid: PuzzleGrid; pieces: PuzzlePiece[]; groups: PuzzleGroup[];
}
interface Drag { groupId: number; pointerId: number; offsetX: number; offsetY: number; startX: number; startY: number; clientX: number; clientY: number; moved: boolean }
interface SnapEffect { key: number; pieceIds: number[]; point: { x: number; y: number } }

function freshGame(row: GalleryRow, image: { src: string; width: number; height: number }, difficulty: PuzzleDifficulty, width: number, height: number): Game {
  const grid = puzzleGrid(image.width, image.height, difficulty, { width, height });
  const layout = puzzleLayout(width, image.width, image.height, grid, height);
  const pieces = createPuzzlePieces(grid);
  return { row, ...image, roundId: crypto.randomUUID(), layoutWidth: width, layoutHeight: height, grid, pieces, groups: createPuzzleGroups(pieces, layout) };
}

function freshSwapRound(image: { width: number; height: number }) {
  const grid = swapPuzzleGrid(image.width, image.height);
  return { id: crypto.randomUUID(), grid, tiles: shuffleSwapPuzzle(grid) };
}

function swapImageSize(matWidth: number, matHeight: number, ratio: number) {
  const width = Math.min(Math.max(1, matWidth - 36), Math.max(1, matHeight - 36) * ratio, 760, 620 * ratio);
  return { width, height: width / ratio };
}

export function PuzzlePanel({ active }: { active: boolean }) {
  const [game, setGame] = useState<Game | null>(null);
  const [swapMode, setSwapMode] = useState(false);
  const [swapRound, setSwapRound] = useState<ReturnType<typeof freshSwapRound> | null>(null);
  const [difficulty, setDifficulty] = useState<PuzzleDifficulty>('easy');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showGuide, setShowGuide] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(readPuzzleSoundPreference);
  const audio = useRef<ReturnType<typeof createPuzzleAudio> | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [snapping, setSnapping] = useState<SnapEffect | null>(null);
  const [showcaseRound, setShowcaseRound] = useState<string | null>(null);
  const [width, setWidth] = useState(800);
  const [height, setHeight] = useState(520);
  const page = useRef<HTMLDivElement>(null);
  const mat = useRef<HTMLDivElement>(null);
  const gameRef = useRef(game);
  const widthRef = useRef(width);
  const heightRef = useRef(height);
  const difficultyRef = useRef(difficulty);
  const pool = useRef<ReturnType<typeof createPuzzleGalleryPool> | null>(null);
  const drawnImages = useRef(new Set<string>());
  const request = useRef(0);
  const z = useRef(100);
  const snapKey = useRef(0);
  const drag = useRef<Drag | null>(null);
  const dragFrame = useRef<number | null>(null);
  const layerPrefetchTimer = useRef<number | null>(null);
  const prefetchedImage = useRef<string | null>(null);
  const clipPrefix = useId().replace(/:/g, '');
  gameRef.current = game; widthRef.current = width; heightRef.current = height;
  const layout = useMemo(() => game ? puzzleLayout(width, game.width, game.height, game.grid, height) : null, [width, height, game?.width, game?.height, game?.grid]);
  const layoutRef = useRef<PuzzleLayout | null>(layout);
  layoutRef.current = layout;
  const complete = game?.groups.length === 1;
  const fixedTiles = swapRound?.tiles.filter((tile, index) => tile === index).length ?? 0;
  const swapComplete = Boolean(swapRound && fixedTiles === swapRound.tiles.length);
  const finished = swapMode ? swapComplete : complete;
  const revealRoundId = swapMode ? swapRound?.id : game?.roundId;
  const showcase = revealRoundId === showcaseRound;
  const swapSize = swapMode && game ? swapImageSize(width, height, game.width / game.height) : null;
  const revealSize = swapMode ? swapSize : layout?.image;
  const currentGrid = swapMode ? swapRound?.grid : game?.grid;
  const progress = swapMode ? fixedTiles : game ? game.pieces.length - game.groups.length : 0;
  const maxProgress = Math.max(1, swapMode ? (swapRound?.tiles.length ?? 0) : (game?.pieces.length ?? 0) - 1);
  const membership = useMemo(() => {
    const result = new Map<number, PuzzleGroup>();
    for (const group of game?.groups ?? []) for (const id of group.pieceIds) result.set(id, group);
    return result;
  }, [game?.groups]);
  const piecePaths = useMemo(() => new Map(game?.pieces.map((piece) => [piece.id, puzzlePiecePath(piece, layout!)])), [game?.pieces, layout]);
  const outlinePaths = useMemo(() => new WeakMap<ReadonlySet<string>, Map<number, string>>(), [layout]);
  const cancelDragFrame = useCallback(() => { if (dragFrame.current !== null) { cancelAnimationFrame(dragFrame.current); dragFrame.current = null; } }, []);
  useEffect(() => cancelDragFrame, [cancelDragFrame]);
  const cancelLayerPrefetch = useCallback(() => {
    if (layerPrefetchTimer.current !== null) { window.clearTimeout(layerPrefetchTimer.current); layerPrefetchTimer.current = null; }
  }, []);
  const prefetchLayers = useCallback((galleryId: string | number) => {
    const id = String(galleryId);
    if (!active || loading || String(gameRef.current?.row.id) !== id) return;
    cancelLayerPrefetch();
    if (prefetchedImage.current === id) return;
    prefetchedImage.current = id;
    void getPuzzleLayers(galleryId).catch(() => {});
  }, [active, loading, cancelLayerPrefetch]);
  const commitGame = useCallback((next: Game) => { gameRef.current = next; setGame(next); }, []);
  const revealReady = useCallback((roundId: string) => setShowcaseRound(roundId), []);
  useEffect(() => {
    const player = createPuzzleAudio(); audio.current = player;
    return () => { player.dispose(); if (audio.current === player) audio.current = null; };
  }, []);
  useEffect(() => { audio.current?.setEnabled(soundEnabled && active); }, [soundEnabled, active]);
  const draw = useCallback(async () => {
    const current = ++request.current;
    setLoading(true); setError(''); setNotice(''); setSnapping(null);
    cancelLayerPrefetch();
    cancelDragFrame(); drag.current = null; setDragging(null); setSelected(null);
    try {
      pool.current ??= createPuzzleGalleryPool();
      const rows = await pool.current.get();
      if (current !== request.current) return;
      const row = pickPuzzleImage(rows, gameRef.current?.row.image_url, Math.random, drawnImages.current);
      if (!row) {
        pool.current = null;
        setError('图库里还没有可用的图片。先保存一幅作品，再来试试。');
        return;
      }
      const image = await loadPuzzleImage(row.image_url);
      if (current !== request.current) return;
      commitGame(freshGame(row, image, difficultyRef.current, widthRef.current, heightRef.current));
      setSwapRound(freshSwapRound(image));
      setShowGuide(false); z.current = 100;
      if (rows.length === 1) setNotice('图库目前只有一张图片；换一张会重新打乱这幅拼图。');
    } catch (err) {
      if (current === request.current) setError(err instanceof Error ? err.message : '抽取图片失败，请重试。');
    } finally { if (current === request.current) setLoading(false); }
  }, [commitGame, cancelDragFrame, cancelLayerPrefetch]);

  useEffect(() => {
    void draw();
    const handleSaved = (event: Event) => {
      const row = parseGallerySavedRow((event as CustomEvent<unknown>).detail);
      if (row) pool.current?.prepend(row);
      else pool.current?.invalidate();
    };
    const handleDeleted = (event: Event) => {
      const id = parseGalleryDeletedId((event as CustomEvent<unknown>).detail);
      if (id !== null) pool.current?.remove(id);
      else pool.current?.invalidate();
    };
    window.addEventListener(GALLERY_SAVED_EVENT, handleSaved);
    window.addEventListener(GALLERY_DELETED_EVENT, handleDeleted);
    return () => {
      ++request.current;
      window.removeEventListener(GALLERY_SAVED_EVENT, handleSaved);
      window.removeEventListener(GALLERY_DELETED_EVENT, handleDeleted);
    };
  }, [draw]);

  useEffect(() => {
    if (!active || loading || !game || prefetchedImage.current === String(game.row.id)) return;
    const galleryId = game.row.id;
    layerPrefetchTimer.current = window.setTimeout(() => prefetchLayers(galleryId), 5000);
    return cancelLayerPrefetch;
  }, [active, loading, game?.row.id, prefetchLayers, cancelLayerPrefetch]);

  useEffect(() => {
    const element = mat.current;
    if (!element || !active) return;
    const fitViewport = () => {
      if (!page.current) return;
      const top = page.current.getBoundingClientRect().top + window.scrollY;
      const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
      page.current.style.setProperty('--puzzle-page-height', `${Math.max(0, viewportHeight - top)}px`);
    };
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target !== element) { fitViewport(); continue; }
        if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
          setWidth(entry.contentRect.width); setHeight(entry.contentRect.height);
        }
      }
    });
    fitViewport();
    observer.observe(element);
    const header = document.querySelector('.studio-header');
    if (header) observer.observe(header);
    window.addEventListener('resize', fitViewport);
    window.visualViewport?.addEventListener('resize', fitViewport);
    return () => { observer.disconnect(); window.removeEventListener('resize', fitViewport); window.visualViewport?.removeEventListener('resize', fitViewport); cancelDragFrame(); drag.current = null; setDragging(null); };
  }, [active, cancelDragFrame]);

  useEffect(() => {
    if (swapMode) return;
    const element = mat.current;
    if (!element || Math.abs(element.clientWidth - width) > 1 || Math.abs(element.clientHeight - height) > 1) return;
    cancelDragFrame(); drag.current = null; setDragging(null); setSnapping(null);
    const previous = gameRef.current;
    if (!previous || previous.layoutWidth === width && previous.layoutHeight === height) return;
    const nextLayout = puzzleLayout(width, previous.width, previous.height, previous.grid, height);
    const reflowed = reflowPuzzleGroups(previous.groups, previous.pieces, nextLayout);
    commitGame({ ...previous, layoutWidth: width, layoutHeight: height, groups: reflowed.groups });
  }, [width, height, swapMode, commitGame, cancelDragFrame]);

  useEffect(() => {
    if (!snapping) return;
    const timer = window.setTimeout(() => setSnapping(null), 650);
    return () => window.clearTimeout(timer);
  }, [snapping]);

  const applyDrag = useCallback((clientX: number, clientY: number) => {
    const moving = drag.current;
    const bounds = mat.current?.getBoundingClientRect();
    const currentLayout = layoutRef.current;
    const current = gameRef.current;
    if (!moving || !bounds || !currentLayout || !current) return;
    moving.clientX = clientX; moving.clientY = clientY;
    moving.moved ||= Math.hypot(clientX - moving.startX, clientY - moving.startY) > 4;
    if (moving.moved) prefetchLayers(current.row.id);
    commitGame({ ...current, groups: positionPuzzleGroup(current.groups, moving.groupId, clientX - bounds.left - mat.current!.clientLeft - moving.offsetX, clientY - bounds.top - mat.current!.clientTop - moving.offsetY, current.pieces, currentLayout) });
  }, [commitGame, prefetchLayers]);

  const moveDrag = useCallback((clientX: number, clientY: number) => {
    const moving = drag.current;
    if (!moving) return;
    moving.clientX = clientX; moving.clientY = clientY;
    moving.moved ||= Math.hypot(clientX - moving.startX, clientY - moving.startY) > 4;
    if (dragFrame.current !== null) return;
    dragFrame.current = requestAnimationFrame(() => {
      dragFrame.current = null;
      const latest = drag.current;
      if (latest) applyDrag(latest.clientX, latest.clientY);
    });
  }, [applyDrag]);

  const flushDrag = useCallback((clientX?: number, clientY?: number) => {
    const moving = drag.current;
    if (!moving) return;
    if (clientX !== undefined && clientY !== undefined) {
      moving.clientX = clientX; moving.clientY = clientY;
      moving.moved ||= Math.hypot(clientX - moving.startX, clientY - moving.startY) > 4;
    }
    if (dragFrame.current !== null) { cancelAnimationFrame(dragFrame.current); dragFrame.current = null; }
    applyDrag(moving.clientX, moving.clientY);
  }, [applyDrag]);

  useEffect(() => {
    if (dragging === null || !active) return;
    let frame = 0;
    const scroll = () => {
      const moving = drag.current;
      if (moving?.moved) {
        const bounds = mat.current?.getBoundingClientRect();
        const speed = bounds && moving.clientY < 120 && bounds.top < 120 ? -10 : bounds && moving.clientY > window.innerHeight - 60 && bounds.bottom > window.innerHeight ? 10 : 0;
        if (speed) { window.scrollBy(0, speed); moveDrag(moving.clientX, moving.clientY); }
      }
      frame = requestAnimationFrame(scroll);
    };
    frame = requestAnimationFrame(scroll);
    return () => cancelAnimationFrame(frame);
  }, [dragging, active, moveDrag]);

  const settleGroup = (groupId: number) => {
    const current = gameRef.current;
    const currentLayout = layoutRef.current;
    if (!current || !currentLayout) return;
    const result = snapPuzzleGroup(current.groups, groupId, current.pieces, currentLayout);
    if (!result.point) return;
    const top = ++z.current;
    let groups = result.groups.map((group) => group.id === groupId ? { ...group, z: top } : group);
    if (groups.length === 1) groups = [centerPuzzleGroup(groups[0], current.pieces, currentLayout)];
    commitGame({ ...current, groups });
    audio.current?.play(groups.length === 1 ? 'complete' : 'snap');
    setSnapping({ key: ++snapKey.current, pieceIds: result.joinedIds, point: result.point });
    setSelected(groupId); setNotice(`吸附成功，已拼成 ${result.joinedIds.length} 块的整体。按住其中任意一块可整组拖动。`);
  };

  const startDrag = (event: PointerEvent<HTMLButtonElement>, group: PuzzleGroup) => {
    if (loading || complete || event.button !== 0 || drag.current || !mat.current) return;
    audio.current?.unlock();
    const bounds = mat.current.getBoundingClientRect();
    drag.current = { groupId: group.id, pointerId: event.pointerId, offsetX: event.clientX - bounds.left - mat.current.clientLeft - group.x, offsetY: event.clientY - bounds.top - mat.current.clientTop - group.y, startX: event.clientX, startY: event.clientY, clientX: event.clientX, clientY: event.clientY, moved: false };
    setDragging(group.id); setSelected(group.id); setNotice(''); setSnapping(null);
    const current = gameRef.current; const top = ++z.current;
    if (current) commitGame({ ...current, groups: current.groups.map((item) => item.id === group.id ? { ...item, z: top } : item) });
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const finishDrag = (event: PointerEvent<HTMLButtonElement>, cancelled = false) => {
    const moving = drag.current;
    if (!moving || moving.pointerId !== event.pointerId) return;
    if (!cancelled) flushDrag(event.clientX, event.clientY);
    else if (dragFrame.current !== null) { cancelAnimationFrame(dragFrame.current); dragFrame.current = null; }
    cancelDragFrame(); drag.current = null; setDragging(null);
    if (!cancelled && moving.moved) settleGroup(moving.groupId);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const moveWithKeyboard = (event: KeyboardEvent<HTMLButtonElement>, group: PuzzleGroup) => {
    const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = directions[event.key];
    if (!direction || loading || complete || drag.current || !gameRef.current || !layout) return;
    audio.current?.unlock();
    event.preventDefault(); setSnapping(null); setSelected(group.id);
    const current = gameRef.current; const step = event.shiftKey ? 1 : 10;
    prefetchLayers(current.row.id);
    commitGame({ ...current, groups: positionPuzzleGroup(current.groups, group.id, group.x + direction[0] * step, group.y + direction[1] * step, current.pieces, layout) });
  };

  const restart = (level = difficulty) => {
    const previous = gameRef.current;
    if (swapMode) {
      if (previous) setSwapRound(freshSwapRound(previous));
      setShowGuide(false); setNotice('');
      return;
    }
    difficultyRef.current = level; setDifficulty(level);
    cancelDragFrame(); drag.current = null; setDragging(null); setSelected(null); setNotice(''); setSnapping(null); z.current = 100;
    if (previous) commitGame(freshGame(previous.row, previous, level, widthRef.current, heightRef.current));
  };

  const changeType = (next: boolean) => {
    if (next === swapMode) return;
    cancelDragFrame(); drag.current = null; setDragging(null); setSelected(null); setSnapping(null);
    setShowGuide(false); setNotice(''); setShowcaseRound(null);
    setSwapMode(next);
  };

  const swapTiles = (tiles: number[], matched: boolean) => {
    setSwapRound((round) => round && { ...round, tiles });
    if (game) prefetchLayers(game.row.id);
    if (matched) audio.current?.play(tiles.every((tile, index) => tile === index) ? 'complete' : 'snap');
  };

  return <div ref={page} className='puzzle-page'>
    <header className='puzzle-intro'>
      <div><p className='studio-eyebrow'>A LITTLE BREAK / IMAGE PUZZLE</p><h1>美图拼图<span>.</span></h1><p>把喜欢的画面，一片片拼回来。</p></div>
      <a href={ROUTE_HASHES.gallery} className='studio-text-link'>图片来自画廊 <span aria-hidden='true'>↗</span></a>
    </header>
    <div className='puzzle-toolbar'>
      <div className='puzzle-options'>
        <fieldset className='puzzle-types'>
          <legend className='sr-only'>拼图类型</legend>
          <button type='button' aria-pressed={!swapMode} onClick={() => changeType(false)}>经典拼图</button>
          <button type='button' aria-pressed={swapMode} onClick={() => changeType(true)}>zzz风格拼图</button>
        </fieldset>
        {!swapMode && <fieldset className='puzzle-levels' disabled={loading}><legend>拼图难度</legend>{PUZZLE_DIFFICULTIES.map((level) => <button key={level.id} type='button' aria-pressed={difficulty === level.id} onClick={() => restart(level.id)}>{level.label}<small>{level.pieceLabel}</small></button>)}</fieldset>}
      </div>
      <div className='puzzle-tools'>
        <button type='button' className='puzzle-tool' aria-label='拼图声效' aria-pressed={soundEnabled} title='轻柔的拼接与完成声效' onClick={() => { const next = !soundEnabled; setSoundEnabled(next); writePuzzleSoundPreference(next); audio.current?.setEnabled(next && active); if (next) audio.current?.unlock(); }}>声效：{soundEnabled ? '开' : '关'}</button>
        <button type='button' className='puzzle-tool' disabled={!game || loading} aria-pressed={showGuide} onClick={() => setShowGuide((show) => !show)}>{showGuide ? '隐藏原图' : '查看原图'}</button>
        <button type='button' className='puzzle-tool' disabled={!game || loading} onClick={() => restart()}>重新打乱</button>
        <button type='button' className='studio-action studio-action-primary puzzle-refresh' disabled={loading} onClick={() => void draw()}><span aria-hidden='true'>↻</span>{loading ? '抽图中…' : '换一张'}</button>
      </div>
    </div>
    {error && <div className='puzzle-feedback' role='alert'><p>{error}</p><button type='button' onClick={() => void draw()} disabled={loading}>重新抽取</button></div>}
    <div className='puzzle-game-meta'>
      <span>{game && currentGrid ? `${game.row.style || '图库作品'}${game.row.character_name ? ' / ' + game.row.character_name : ''} · ${currentGrid.columns} 列 × ${currentGrid.rows} 行 · 共 ${currentGrid.columns * currentGrid.rows} 块` : '随机抽取画廊全部图片'}</span>
      <strong aria-live='polite'>{game && (swapMode ? `已归位 ${fixedTiles} / ${maxProgress}` : `还剩 ${game.groups.length} 组`)}</strong>
    </div>
    <div className='puzzle-progress' role='progressbar' aria-label='拼图完成度' aria-valuenow={progress} aria-valuemin={0} aria-valuemax={maxProgress}><span style={{ width: `${progress / maxProgress * 100}%` }} /></div>
    {showGuide && game && (!swapMode || finished) && <figure className='puzzle-reference'><img src={game.src} alt='拼图原图提示' draggable={false} /><figcaption>{swapMode ? '原图参考' : '原图参考 · 可以在桌面任意位置拼接'}</figcaption></figure>}
    {swapMode
      ? <p id='puzzle-help' className='puzzle-help'>拖动碎片，或依次点选两格来交换。归位后锁定，拼完可切换视差效果。</p>
      : <p id='puzzle-help' className='puzzle-help' title='键盘可用方向键移动，Shift 加方向键微调'>拖动碎片，松开吸附；拼好的部分可以整组移动，完成后自动进入视差展示。<span className='sr-only'>键盘可用方向键移动，Shift 加方向键微调。</span></p>}
    <p className={swapMode ? 'puzzle-status puzzle-swap-status' : 'puzzle-status'} role='status'>{finished
      ? swapMode ? (showcase ? '拼好了！' : '拼好了！正在开启视差展示。') : showcase ? '拼好了！移动鼠标查看视差，左键翻页切换效果，也可以切回原画 2D。' : '拼好了！画面正在归中，即将开启视差展示。'
      : notice || (loading ? '正在从图库抽取图片…' : swapMode ? '' : '自由拼接，没有固定落点。站内切换页面会保留进度，生图任务继续运行。')}</p>
    <div ref={mat} className='puzzle-mat' data-type={swapMode ? 'zzz' : 'classic'} data-complete={finished} data-showcase={showcase} data-group-count={swapMode ? undefined : game?.groups.length} aria-label='拼图区域' aria-describedby='puzzle-help' aria-busy={loading}>
      {game && swapRound && swapSize ? <SwapPuzzleBoard key={swapRound.id} src={game.src} width={swapSize.width} height={swapSize.height}
        grid={swapRound.grid} tiles={swapRound.tiles} complete={swapComplete} showcase={showcase} preview={showGuide} disabled={loading || !active}
        onChange={swapTiles} onInteract={() => audio.current?.unlock()} /> :
      game && layout ? <>
        {game.pieces.map((piece) => {
          const group = membership.get(piece.id)!;
          const position = piecePosition(piece, group, game.pieces, layout);
          const path = piecePaths.get(piece.id)!;
          const cells = puzzleGroupGeometry(group, game.pieces).cells;
          let outlines = outlinePaths.get(cells);
          if (!outlines) { outlines = new Map(); outlinePaths.set(cells, outlines); }
          let outline = outlines.get(piece.id);
          if (outline === undefined) { outline = puzzlePiecePath(piece, layout, cells); outlines.set(piece.id, outline); }
          const clip = `${clipPrefix}-${piece.id}`;
          const w = layout.cellWidth + layout.padding * 2; const h = layout.cellHeight + layout.padding * 2;
          const snappingPiece = snapping?.pieceIds.includes(piece.id);
          return <button key={piece.id} type='button' className='puzzle-piece' data-piece={piece.id} data-group={group.id} data-group-size={group.pieceIds.length} data-connected={group.pieceIds.length > 1} data-active={selected === group.id} data-snapping={Boolean(snappingPiece)} data-centering={complete} data-dragging={dragging === group.id} aria-label={`拼图碎片 ${piece.id + 1}${group.pieceIds.length > 1 ? `，${group.pieceIds.length} 块的整体` : ''}`} tabIndex={piece.id === group.pieceIds[0] ? 0 : -1} disabled={loading || complete} style={{ transform: `translate(${position.x - layout.padding}px, ${position.y - layout.padding}px)`, width: w, height: h, zIndex: group.z }} onPointerDown={(event) => startDrag(event, group)} onPointerMove={(event) => { if (drag.current?.pointerId === event.pointerId) { event.preventDefault(); moveDrag(event.clientX, event.clientY); } }} onPointerUp={(event) => finishDrag(event)} onPointerCancel={(event) => finishDrag(event, true)} onLostPointerCapture={(event) => finishDrag(event, true)} onFocus={() => setSelected(group.id)} onKeyDown={(event) => moveWithKeyboard(event, group)} onKeyUp={(event) => { if (event.key.startsWith('Arrow')) { event.preventDefault(); settleGroup(group.id); } }}>
            <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden='true'>
              <defs><clipPath id={clip}><path d={path} /></clipPath></defs>
              <image href={game.src} x={layout.padding - piece.col * layout.cellWidth} y={layout.padding - piece.row * layout.cellHeight} width={layout.image.width} height={layout.image.height} preserveAspectRatio='none' clipPath={`url(#${clip})`} />
              <path d={path} className='puzzle-piece-hit' />
              <path key={snappingPiece ? snapping!.key : 'outline'} d={outline} className='puzzle-piece-outline' />
            </svg>
          </button>;
        })}
        {snapping && <span key={snapping.key} className='puzzle-snap-burst' aria-hidden='true' style={{ left: snapping.point.x, top: snapping.point.y }} />}
      </> : <div className='puzzle-empty'><span aria-hidden='true'>◇</span><p>{loading ? '把美图变成一桌拼图…' : '保存喜欢的作品，就能在这里拼起来。'}</p>{!loading && <a href={ROUTE_HASHES.gallery} className='studio-text-link'>去画廊看看 ↗</a>}</div>}
      {finished && game && revealRoundId && revealSize && <PuzzleReveal key={`reveal-${revealRoundId}`} src={game.src} galleryId={game.row.id}
        width={revealSize.width} height={revealSize.height} matWidth={swapMode ? width : layout?.width ?? width} matHeight={swapMode ? height : layout?.height ?? height}
        roundId={revealRoundId} active={active} disabled={loading} onReady={revealReady} />}
    </div>
  </div>;
}
