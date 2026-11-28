import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

interface VirtualListProps<T> {
  items: T[];
  rowHeight: number;
  renderItem: (item: T, index: number) => ReactNode;
  keyOf: (item: T, index: number) => string;
  threshold?: number;
  maxHeight?: number;
  className?: string;
  role?: 'list' | 'presentation';
  ariaLabel?: string;
  empty?: ReactNode;
}

export function VirtualList<T>({ items, rowHeight, renderItem, keyOf, threshold = 50, maxHeight = 460, className = '', role = 'list', ariaLabel, empty }: VirtualListProps<T>) {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: items.length, getScrollElement: () => parentRef.current, estimateSize: () => rowHeight, overscan: 8 });
  if (!items.length) return empty ? <div className={className}>{empty}</div> : null;
  if (items.length <= threshold) return <div className={`virtual-static ${className}`} role={role} aria-label={ariaLabel}>{items.map((item, index) => <div key={keyOf(item, index)} className="virtual-static-item" role={role === 'list' ? 'listitem' : undefined}>{renderItem(item, index)}</div>)}</div>;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = virtualizer.range?.startIndex ?? 0;
    const next = event.key === 'ArrowDown' ? current + 1
      : event.key === 'ArrowUp' ? Math.max(0, current - 1)
        : event.key === 'PageDown' ? current + 6
          : event.key === 'PageUp' ? Math.max(0, current - 6)
            : event.key === 'Home' ? 0
              : event.key === 'End' ? items.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    virtualizer.scrollToIndex(Math.min(items.length - 1, next), { align: 'auto' });
  };

  return <div ref={parentRef} className={`virtual-scroll ${className}`} role={role} aria-label={ariaLabel} tabIndex={0} style={{ maxHeight }} onKeyDown={onKeyDown}
    onFocusCapture={(event) => {
      const index = Number((event.target as HTMLElement).closest('[data-index]')?.getAttribute('data-index') ?? -1);
      if (index >= 0 && (index < (virtualizer.range?.startIndex ?? 0) || index > (virtualizer.range?.endIndex ?? 0))) virtualizer.scrollToIndex(index, { align: 'auto' });
    }}>
    <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
      {virtualizer.getVirtualItems().map((row) => <div key={keyOf(items[row.index], row.index)} data-index={row.index} className="virtual-item" role={role === 'list' ? 'listitem' : undefined}
        style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: row.size, transform: `translateY(${row.start}px)` }}>
        {renderItem(items[row.index], row.index)}
      </div>)}
    </div>
  </div>;
}

interface VirtualTableProps<T> {
  items: T[];
  columns: string;
  headers: ReactNode[];
  renderCells: (item: T, index: number) => ReactNode[];
  keyOf: (item: T, index: number) => string;
  threshold?: number;
  height?: number;
  minWidth?: number;
  className?: string;
  ariaLabel: string;
  empty?: ReactNode;
}

export function VirtualTable<T>({ items, columns, headers, renderCells, keyOf, threshold = 50, height = 460, minWidth = 780, className = '', ariaLabel, empty }: VirtualTableProps<T>) {
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: items.length, getScrollElement: () => parentRef.current, estimateSize: () => 52, overscan: 8 });
  if (!items.length) return empty ? <div className={className}>{empty}</div> : null;
  if (items.length <= threshold) return <div className="table-scroll"><table className={`data-table ${className}`} aria-label={ariaLabel}><thead><tr>{headers.map((header, index) => <th key={index}>{header}</th>)}</tr></thead>
    <tbody>{items.map((item, index) => <tr className="data-row" key={keyOf(item, index)}>{renderCells(item, index).map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody></table></div>;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = virtualizer.range?.startIndex ?? 0;
    const next = event.key === 'ArrowDown' ? current + 1
      : event.key === 'ArrowUp' ? Math.max(0, current - 1)
        : event.key === 'PageDown' ? current + 8
          : event.key === 'PageUp' ? Math.max(0, current - 8)
            : event.key === 'Home' ? 0
              : event.key === 'End' ? items.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    virtualizer.scrollToIndex(Math.min(items.length - 1, next), { align: 'auto' });
  };

  return <div className={`virtual-table ${className}`} role="table" aria-label={ariaLabel}>
    <div className="virtual-table-head" role="rowgroup"><div role="row" className="virtual-table-grid" style={{ gridTemplateColumns: columns, minWidth }}>{headers.map((header, index) => <div role="columnheader" className="virtual-cell" key={index}>{header}</div>)}</div></div>
    <div ref={parentRef} className="virtual-table-scroll" role="rowgroup" tabIndex={0} style={{ height }} onKeyDown={onKeyDown}
      onFocusCapture={(event) => {
        const index = Number((event.target as HTMLElement).closest('[data-index]')?.getAttribute('data-index') ?? -1);
        if (index >= 0 && (index < (virtualizer.range?.startIndex ?? 0) || index > (virtualizer.range?.endIndex ?? 0))) virtualizer.scrollToIndex(index, { align: 'auto' });
      }}>
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative', minWidth }}>
        {virtualizer.getVirtualItems().map((row) => <div key={keyOf(items[row.index], row.index)} data-index={row.index} role="row" className="virtual-table-grid virtual-row"
          style={{ gridTemplateColumns: columns, minWidth, height: row.size, transform: `translateY(${row.start}px)` }}>
          {renderCells(items[row.index], row.index).map((cell, cellIndex) => <div role="cell" className="virtual-cell" key={cellIndex}>{cell}</div>)}
        </div>)}
      </div>
    </div>
  </div>;
}
