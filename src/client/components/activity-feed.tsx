import { Sparkles } from 'lucide-react';
import type { Activity as ActivityRecord } from '@shared/types';
import { timeAgo } from '../lib/format';
import { EmptyState } from './ui';
import { VirtualList } from './virtual';

export function ActivityFeed({ records }: { records: ActivityRecord[] }) {
  return <VirtualList items={records} rowHeight={48} className="activity-feed" ariaLabel="Workspace activity" keyOf={(record) => record.id}
    empty={<EmptyState title="No activity yet" text="Workspace changes are recorded here as they happen." />}
    renderItem={(record) => <div className="activity-item"><span className="activity-icon"><Sparkles size={14} /></span><span className="activity-copy"><b>{record.description}</b><small>{record.actorDisplayName || 'Unattributed'} · {timeAgo(record.createdAt)}</small></span></div>} />;
}
