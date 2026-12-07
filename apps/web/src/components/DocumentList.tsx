import { displayTitle } from '@reviewr/shared';
import { useQuery } from '@tanstack/react-query';
import { api, inlineError, queryKeys } from '../api';
import { formatDate } from '../format';
import { ErrorBanner } from './ErrorBanner';

interface Props {
  selectedId: string | undefined;
  onSelect: (id: string) => void;
}

export const DocumentList = ({ selectedId, onSelect }: Props) => {
  const documents = useQuery({ queryKey: queryKeys.documents, queryFn: () => api.listDocuments() });

  // The global banner announces connectivity failures.
  const message = documents.isError ? inlineError(documents.error) : undefined;

  return (
    <>
      <div className="list-banner" role="status" aria-live="polite">
        {message !== undefined && (
          <ErrorBanner
            key={documents.errorUpdatedAt}
            title="Couldn’t load documents"
            detail={message}
            shortLabel="Document list unavailable"
          />
        )}
      </div>
      {documents.isPending && <p className="muted">Loading…</p>}
      {documents.isSuccess &&
        (documents.data.length === 0 ? (
          <p className="muted">No documents yet.</p>
        ) : (
          <nav>
            <ul className="document-list">
              {documents.data.map((document) => (
                <li key={document.id}>
                  <button
                    className={document.id === selectedId ? 'document-item selected' : 'document-item'}
                    onClick={() => onSelect(document.id)}
                  >
                    <span className="document-title">{displayTitle(document)}</span>
                    <span className="muted small">{formatDate(document.updatedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        ))}
    </>
  );
};
