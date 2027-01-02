import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { lazy, Suspense } from "react";

import { preloadChunk, trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import type { PreviewMiniPlayerState } from "~/previewMiniPlayerStore";

const loadThreadPreviewMiniPlayer = () =>
  import("./ThreadPreviewMiniPlayer").then((module) => ({
    default: module.ThreadPreviewMiniPlayer,
  }));

const LazyThreadPreviewMiniPlayer = lazy(() => trackRequiredChunkLoad(loadThreadPreviewMiniPlayer));

export function preloadThreadPreviewMiniPlayer(): void {
  preloadChunk(loadThreadPreviewMiniPlayer);
}

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly miniPlayer: PreviewMiniPlayerState;
  readonly onOpenedInPanel?: () => void;
}

export function ThreadPreviewMiniPlayerHost({ threadRef, miniPlayer, onOpenedInPanel }: Props) {
  return (
    <Suspense fallback={null}>
      <LazyThreadPreviewMiniPlayer
        threadRef={threadRef}
        miniPlayer={miniPlayer}
        {...(onOpenedInPanel ? { onOpenedInPanel } : {})}
      />
    </Suspense>
  );
}
