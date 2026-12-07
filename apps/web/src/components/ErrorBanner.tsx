import { useId, useState } from 'react';

interface Props {
  title: string;
  detail: string;
  shortLabel: string;
}

const WarningIcon = () => (
  <svg
    aria-hidden="true"
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M10.3 4.9 2.7 18a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 4.9a2 2 0 0 0-3.4 0zM12 9v4m0 4h.01" />
  </svg>
);

export const ErrorBanner = ({ title, detail, shortLabel }: Props) => {
  const [expanded, setExpanded] = useState(true);
  const id = useId();

  return (
    <div className={expanded ? 'error-banner' : 'error-banner-collapsed'}>
      {expanded && (
        <span className="error-banner-symbol">
          <WarningIcon />
        </span>
      )}
      <div id={id} role="status" hidden={!expanded} className="error-banner-copy">
        <strong>{title}</strong>
        <span>{detail}</span>
      </div>
      <button
        type="button"
        className="error-banner-control"
        aria-label={expanded ? `Dismiss: ${title}` : shortLabel}
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? (
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        ) : (
          <WarningIcon />
        )}
        {!expanded && (
          <span aria-hidden="true" className="error-banner-tooltip">
            {shortLabel}
          </span>
        )}
      </button>
    </div>
  );
};
