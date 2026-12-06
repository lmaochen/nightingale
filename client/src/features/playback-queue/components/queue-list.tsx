import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVerticalIcon, MicVocalIcon, Trash2Icon } from 'lucide-react';

import type { PlaybackQueueEntry } from '@/bridge/playback-queue';
import { AlbumArt } from '@/features/library/components/song/album-art';
import { t } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { cn } from '@/shared/utils/cn';

type QueueListProps = {
  entries: PlaybackQueueEntry[];
  disabled: boolean;
  onMove: (input: { id: string; targetIndex: number }) => void;
  onRemove: (id: string) => void;
  /**
   * Phones have no room for a grip and no cursor, so the whole row drags. The
   * desktop sidebar keeps a dedicated handle instead.
   */
  dragFromRow?: boolean;
  /** Reordering is offered unless the viewer may not steer the queue. */
  sortable?: boolean;
  /** Which entries the viewer may remove; everything by default. */
  canRemove?: (entry: PlaybackQueueEntry) => boolean;
  /** Marks this guest's own requests instead of repeating their name. */
  viewerGuestId?: string;
};

type QueueItemProps = {
  entry: PlaybackQueueEntry;
  index: number;
  disabled: boolean;
  onRemove: (id: string) => void;
  drag: 'row' | 'handle' | 'none';
  removable: boolean;
  viewerGuestId: string | undefined;
};

function Requester({
  entry,
  viewerGuestId,
}: {
  entry: PlaybackQueueEntry;
  viewerGuestId: string | undefined;
}) {
  if (entry.requestedBy === null) {
    return null;
  }

  return (
    <p className="flex min-w-0 items-center gap-1 text-xs text-primary">
      <MicVocalIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">
        {entry.requestedBy.id === viewerGuestId
          ? t('party.queue.requestedByYou')
          : entry.requestedBy.name}
      </span>
    </p>
  );
}

function rowDragClass(rowDrags: boolean, disabled: boolean): string | false {
  return (
    rowDrags &&
    cn(
      'focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none',
      disabled ? 'cursor-default' : 'cursor-grab active:cursor-grabbing',
    )
  );
}

function QueueItem({
  entry,
  index,
  disabled,
  onRemove,
  drag,
  removable,
  viewerGuestId,
}: QueueItemProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: entry.id,
    disabled: disabled || drag === 'none',
  });
  const rowDrags = drag === 'row';
  const rowDrag = rowDrags
    ? {
        ...listeners,
        tabIndex: disabled ? undefined : 0,
        'aria-label': t('playbackQueue.reorderLabel', { title: entry.song.title }),
        title: t('playbackQueue.queueList.dragToReorder'),
      }
    : {};

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(
        'flex items-center gap-2 bg-background py-2 first:pt-0 last:pb-0',
        isDragging && 'relative z-10 opacity-60',
        rowDragClass(rowDrags, disabled),
      )}
      {...rowDrag}
    >
      {drag === 'handle' ? (
        <button
          type="button"
          disabled={disabled}
          className="-ml-1 grid size-6 shrink-0 touch-none cursor-grab place-items-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary active:cursor-grabbing disabled:cursor-not-allowed disabled:opacity-50"
          aria-label={t('playbackQueue.reorderLabel', { title: entry.song.title })}
          title={t('playbackQueue.queueList.dragToReorder')}
          {...attributes}
          {...listeners}
        >
          <GripVerticalIcon className="size-4" />
        </button>
      ) : null}
      <AlbumArt song={entry.song} className="size-10 rounded-sm" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
          <p className="truncate">{entry.song.title}</p>
          {index === 0 ? (
            <span className="shrink-0 text-xs font-medium text-primary">
              {t('playbackQueue.queueList.nextUp')}
            </span>
          ) : null}
        </div>
        <p className="truncate text-xs text-muted-foreground">{entry.song.artist || '—'}</p>
        <Requester entry={entry} viewerGuestId={viewerGuestId} />
      </div>
      {removable ? (
        <Button
          variant="ghost"
          size="icon-lg"
          disabled={disabled}
          onClick={() => onRemove(entry.id)}
          aria-label={t('playbackQueue.removeLabel', { title: entry.song.title })}
        >
          <Trash2Icon />
        </Button>
      ) : null}
    </li>
  );
}

export function QueueList({
  entries,
  disabled,
  onMove,
  onRemove,
  dragFromRow = false,
  sortable = true,
  canRemove,
  viewerGuestId,
}: QueueListProps) {
  const pointerSensor = useSensor(PointerSensor, { activationConstraint: { distance: 6 } });
  const mouseSensor = useSensor(MouseSensor, { activationConstraint: { distance: 6 } });
  // A short hold keeps a row drag from fighting the page scroll on touch.
  const touchSensor = useSensor(TouchSensor, {
    activationConstraint: { delay: 200, tolerance: 8 },
  });
  const keyboardSensor = useSensor(KeyboardSensor, {
    coordinateGetter: sortableKeyboardCoordinates,
  });
  const sensors = useSensors(
    ...(dragFromRow ? [mouseSensor, touchSensor] : [pointerSensor]),
    keyboardSensor,
  );
  const finishDrag = ({ active, over }: DragEndEvent) => {
    if (over === null || active.id === over.id) {
      return;
    }
    const targetIndex = entries.findIndex((entry) => entry.id === over.id);
    if (targetIndex >= 0) {
      onMove({ id: String(active.id), targetIndex });
    }
  };

  const drag = dragFromRow ? 'row' : 'handle';

  if (entries.length === 0) {
    return (
      <p className="py-8 text-center text-sm text-muted-foreground">
        {t('playbackQueue.queueList.queueIsEmpty')}
      </p>
    );
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={finishDrag}>
      <SortableContext
        items={entries.map((entry) => entry.id)}
        strategy={verticalListSortingStrategy}
      >
        <ol className="divide-y">
          {entries.map((entry, index) => (
            <QueueItem
              key={entry.id}
              entry={entry}
              index={index}
              disabled={disabled}
              onRemove={onRemove}
              drag={sortable ? drag : 'none'}
              removable={canRemove === undefined || canRemove(entry)}
              viewerGuestId={viewerGuestId}
            />
          ))}
        </ol>
      </SortableContext>
    </DndContext>
  );
}
