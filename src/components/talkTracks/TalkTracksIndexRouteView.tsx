import { invoke, askDialog } from "../../lib/platform";
import { getErrorMessage, toastError } from "../../utils/toastUtils";
import { TalkTracksCardsView } from "../TalkTracksCardsView";
import type { TalkTrack } from "../../types";

interface TalkTracksIndexRouteViewProps {
  talkTracks: TalkTrack[];
  onViewTalkTrack: (trackId: number | string) => void;
  onRefreshTalkTracks: () => Promise<void>;
}

export function TalkTracksIndexRouteView({
  talkTracks,
  onViewTalkTrack,
  onRefreshTalkTracks,
}: TalkTracksIndexRouteViewProps) {
  return (
    <TalkTracksCardsView
      talkTracks={talkTracks}
      onViewTalkTrack={onViewTalkTrack}
      onNewTalkTrack={async () => {
        try {
          const newId = await invoke<number>("create_talk_track", {
            title: "Untitled Track",
          });
          await onRefreshTalkTracks();
          onViewTalkTrack(newId);
        } catch (error) {
          console.error("Failed to create talk track:", error);
          toastError(`Failed to create talk track: ${getErrorMessage(error)}`);
        }
      }}
      onDeleteTalkTrack={async (trackId) => {
        const confirmed = await askDialog("Delete this talk track?", {
          title: "Delete Talk Track",
          kind: "warning",
        });
        if (!confirmed) return;

        try {
          await invoke("delete_talk_track", { id: trackId });
          await onRefreshTalkTracks();
        } catch (error) {
          console.error("Failed to delete talk track:", error);
          toastError(`Failed to delete talk track: ${getErrorMessage(error)}`);
        }
      }}
      onRefreshTalkTracks={() => {
        void onRefreshTalkTracks();
      }}
    />
  );
}
