import type { ReactNode } from 'react';
import { useId, useState } from 'react';

interface Props {
  title: string;
  detail: string;
  /** What the warning icon left by a closed card says on hover, e.g. "Offline". */
  shortLabel: string;
  /** The card's symbol: a warning sign by default. */
  icon?: ReactNode;
  /** Announces the card as it appears, when no live region holds it already. */
  alert?: boolean;
}

const Svg = ({ size, children }: { size: number; children: ReactNode }) => (
  <svg
    aria-hidden="true"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {children}
  </svg>
);

/** "triangle-alert" from Lucide (ISC licence). */
const WarningIcon = () => (
  <Svg size={18}>
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </Svg>
);

/**
 * An error, on the notification card: it can be closed, which leaves a red warning icon that names the error on hover
 * and opens the card again. It goes away with the error.
 */
export const ErrorCard = ({ title, detail, shortLabel, icon, alert = false }: Props) => {
  const [open, setOpen] = useState(true);
  const id = useId();

  return (
    <div className={open ? 'toast error-card' : 'error-card-closed'}>
      {open && <span className="toast-icon">{icon ?? <WarningIcon />}</span>}
      <div id={id} role={alert ? 'alert' : undefined} hidden={!open} className="toast-text">
        <strong>{title}</strong>
        <span>{detail}</span>
      </div>
      <button
        type="button"
        className={open ? 'error-card-close' : 'error-card-reopen'}
        aria-label={open ? `Close: ${title}` : shortLabel}
        aria-controls={id}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? (
          <Svg size={16}>
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </Svg>
        ) : (
          <WarningIcon />
        )}
        {!open && (
          <span aria-hidden="true" className="error-card-tooltip">
            {shortLabel}
          </span>
        )}
      </button>
    </div>
  );
};
