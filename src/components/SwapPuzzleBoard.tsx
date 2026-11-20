import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { PuzzleGrid } from '../lib/puzzle';

interface Drag {
  pointerId: number;
  index: number;
  startX: number;
  startY: number;
  left: number;
  top: number;
  moved: boolean;
}

interface DragPreview {
  index: number;
  target: number | null;
  x: number;
  y: number;
}

interface Props {
  src: string;
  width: number;
  height: number;
  grid: PuzzleGrid;
  tiles: number[];
  complete: boolean;
  showcase: boolean;
  preview: boolean;
  disabled: boolean;
  onChange: (tiles: number[], matched: boolean) => void;
  onInteract: () => void;
}

export function SwapPuzzleBoard({ src, width, height, grid: { rows, columns }, tiles, complete, showcase, preview, disabled, onChange, onInteract }: Props) {
  const board = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null);
  const [landed, setLanded] = useState<number[]>([]);
  const blocked = disabled || preview || complete;
  const tileStyle = (tile: number) => ({
    backgroundImage: `url(${JSON.stringify(src)})`,
    backgroundSize: `${columns * 100}% ${rows * 100}%`,
    backgroundPosition: `${(tile % columns) / (columns - 1) * 100}% ${Math.floor(tile / columns) / (rows - 1) * 100}%`,
  });

  useEffect(() => {
    if (!blocked) return;
    drag.current = null;
    setDragPreview(null);
    setSelected(null);
  }, [blocked]);

  function swap(from: number, to: number) {
    if (blocked || from === to || tiles[from] === from || tiles[to] === to) return;
    const next = [...tiles];
    [next[from], next[to]] = [next[to], next[from]];
    const placed = [from, to].filter((index) => next[index] === index);
    setLanded(placed);
    onChange(next, placed.length > 0);
  }

  function choose(index: number) {
    if (blocked || tiles[index] === index) return;
    if (selected === null) {
      setSelected(index);
    } else {
      setSelected(null);
      swap(selected, index);
    }
  }

  function targetAt(x: number, y: number) {
    const button = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-swap-cell]');
    return button && board.current?.contains(button) ? Number(button.dataset.swapCell) : null;
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>, index: number) {
    if (blocked || tiles[index] === index || drag.current || event.button !== 0) return;
    onInteract();
    const cell = event.currentTarget.getBoundingClientRect();
    const bounds = board.current!.getBoundingClientRect();
    drag.current = {
      pointerId: event.pointerId,
      index,
      startX: event.clientX,
      startY: event.clientY,
      left: cell.left - bounds.left,
      top: cell.top - bounds.top,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function updateDrag(event: PointerEvent<HTMLButtonElement>) {
    const moving = drag.current;
    if (!moving || moving.pointerId !== event.pointerId) return;
    const dx = event.clientX - moving.startX;
    const dy = event.clientY - moving.startY;
    moving.moved ||= Math.hypot(dx, dy) > 5;
    if (!moving.moved) return;
    const target = targetAt(event.clientX, event.clientY);
    setDragPreview({
      index: moving.index,
      target: target !== null && target !== moving.index && tiles[target] !== target ? target : null,
      x: moving.left + dx,
      y: moving.top + dy,
    });
  }

  function finishDrag(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const moving = drag.current;
    if (!moving || moving.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragPreview(null);
    if (cancelled) return;
    const target = targetAt(event.clientX, event.clientY);
    const moved = moving.moved || Math.hypot(event.clientX - moving.startX, event.clientY - moving.startY) > 5;
    if (moved) {
      setSelected(null);
      if (target !== null) swap(moving.index, target);
    } else if (target === moving.index) {
      choose(moving.index);
    }
  }

  return <div className='puzzle-swap-frame' data-complete={complete} aria-hidden={showcase || undefined}>
    <div ref={board} className='puzzle-swap-board' style={{
      width, height, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
      gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
    }}>
      {tiles.map((tile, index) => {
        const locked = tile === index;
        return <button
          type='button' key={index} className='puzzle-swap-cell' style={tileStyle(tile)}
          data-swap-cell={index} data-tile={tile} data-locked={locked}
          data-landed={landed.includes(index)} data-target={dragPreview?.target === index}
          data-drag-origin={dragPreview?.index === index}
          disabled={blocked} aria-disabled={locked || undefined} tabIndex={locked ? -1 : undefined}
          aria-pressed={selected === index}
          aria-label={`第 ${Math.floor(index / columns) + 1} 行第 ${index % columns + 1} 列${locked ? '，已归位' : ''}`}
          onPointerDown={(event) => startDrag(event, index)}
          onPointerMove={updateDrag}
          onPointerUp={finishDrag}
          onPointerCancel={(event) => finishDrag(event, true)}
          onLostPointerCapture={(event) => finishDrag(event, true)}
          onClick={(event) => { if (event.detail === 0) { onInteract(); choose(index); } }}
        />;
      })}
      {dragPreview && <div className='puzzle-swap-ghost' aria-hidden='true' style={{
        ...tileStyle(tiles[dragPreview.index]),
        width: width / columns, height: height / rows,
        transform: `translate(${dragPreview.x}px, ${dragPreview.y}px)`,
      }} />}
      {(preview || complete) && <img className='puzzle-swap-image' src={src}
        alt={complete ? '拼好的完整图片' : '拼图原图提示'} draggable={false} />}
      {complete && landed.length > 0 && <span className='puzzle-swap-clear' aria-hidden='true' />}
    </div>
  </div>;
}
