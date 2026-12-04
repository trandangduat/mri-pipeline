import React, {useEffect, useState} from 'react';
import {AlertTriangle} from 'lucide-react';
import {AppProviders} from './providers/AppProviders';
import {AppRouter} from './router/AppRouter';
import {Toaster} from './components/Toaster';
import {ModalPortal} from './components/ModalPortal';
import {Button} from './components/ui';
import {BackendClient} from './api/client';

interface CloseConfirmState {
  activeUploads: number;
  activeDownloads: number;
}

function ActiveTransferCloseGuard() {
  const [confirmState, setConfirmState] = useState<CloseConfirmState | null>(null);
  const bypassRef = React.useRef(false);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;

    const setup = async () => {
      try {
        const {getCurrentWindow} = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const fn = await win.onCloseRequested(async (event) => {
          if (bypassRef.current) return;
          event.preventDefault();
          try {
            const client = new BackendClient();
            const transfers = await client.fetchActiveTransfers();
            if (transfers.active_uploads > 0 || transfers.active_downloads > 0) {
              setConfirmState({
                activeUploads: transfers.active_uploads,
                activeDownloads: transfers.active_downloads,
              });
              return;
            }
          } catch {
            // Backend unreachable or timed out — allow closing cleanly
          }
          bypassRef.current = true;
          await win.destroy();
        });
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      } catch {
        // Not running inside Tauri window (e.g. browser dev preview)
      }
    };

    void setup();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  if (!confirmState) return null;

  const handleCloseAnyway = async () => {
    bypassRef.current = true;
    setConfirmState(null);
    try {
      const {getCurrentWindow} = await import('@tauri-apps/api/window');
      await getCurrentWindow().destroy();
    } catch {
      window.close();
    }
  };

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="active-transfers-close-title"
        className="fixed inset-0 z-50 flex items-center justify-center bg-cursor-ink/40 p-4"
      >
        <div className="w-full max-w-md rounded-xl border border-cursor-hairline bg-cursor-surface-card p-5 shadow-lg">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 flex-none items-center justify-center rounded-lg bg-cursor-semantic-warning/15 text-cursor-semantic-warning">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <h3 id="active-transfers-close-title" className="m-0 text-sm font-semibold text-cursor-ink">
                Active transfers in progress
              </h3>
              <div className="mt-2 space-y-1.5 text-xs text-cursor-body">
                {confirmState.activeUploads > 0 && (
                  <p className="m-0">
                    Closing now will stop uploading remaining local inputs. The server will pause cleanly after the heartbeat timeout.
                  </p>
                )}
                {confirmState.activeDownloads > 0 && (
                  <p className="m-0">
                    Closing now will pause automatic lazy downloads. Reopening NeuroFlow and reconnecting SSH will resume downloading remaining subjects.
                  </p>
                )}
              </div>
            </div>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setConfirmState(null)}>
              Stay Open
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => void handleCloseAnyway()}
            >
              Close Anyway
            </Button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

export function App() {
  return (
    <AppProviders>
      <AppRouter />
      <Toaster />
      <ActiveTransferCloseGuard />
    </AppProviders>
  );
}

