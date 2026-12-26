import { formatDate } from '@/lib/money';
import { NOT_REVIEWED, type Template } from '@/lib/templates';

/** Whether a template can be used, and for a contract or an NDA, whether an advocate has read this version. */
export function TemplateState({ template: t }: { template: Pick<Template, 'gaps' | 'review' | 'archived'> }) {
  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6 }}>
      {t.archived && <span className="tag">Put away</span>}
      {t.gaps > 0 && <span className="tag tag-warning">{t.gaps === 1 ? '1 part' : `${t.gaps} parts`} still to write</span>}
      {t.review === null && <span className="tag tag-warning">{NOT_REVIEWED}</span>}
      {t.review && <span className="tag tag-success" title={`Marked by ${t.review.markedBy}`}>Read by {t.review.advocate}, {formatDate(t.review.on)}</span>}
      {!t.archived && t.gaps === 0 && t.review === undefined && <span className="tag">Ready</span>}
    </span>
  );
}
