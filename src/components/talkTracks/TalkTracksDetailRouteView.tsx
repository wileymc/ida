import type { Dispatch, SetStateAction } from "react";
import { invoke } from "../../lib/platform";
import { getErrorMessage, toastError } from "../../utils/toastUtils";
import { TalkTracksPage } from "../TalkTracksPage";
import type { TalkTrack } from "../../types";

interface TalkTracksDetailRouteViewProps {
  activeTalkTrackId: number | string;
  talkTracks: TalkTrack[];
  setTalkTracks: Dispatch<SetStateAction<TalkTrack[]>>;
  onBackToIndex: () => void;
  onRefreshTalkTracks: () => Promise<void>;
  onSetActiveTalkTrackId: (trackId: number | string) => void;
}

export function TalkTracksDetailRouteView({
  activeTalkTrackId,
  talkTracks,
  setTalkTracks,
  onBackToIndex,
  onRefreshTalkTracks,
  onSetActiveTalkTrackId,
}: TalkTracksDetailRouteViewProps) {
  return (
    <div className="talk-tracks-panel-wrapper ui-fill-col">
      <TalkTracksPage
        activeTalkTrackId={activeTalkTrackId}
        talkTracks={talkTracks}
        onBackToIndex={onBackToIndex}
        onNewTalkTrack={async () => {
          try {
            const newId = await invoke<number>("create_talk_track", {
              title: "Untitled Track",
            });
            await onRefreshTalkTracks();
            onSetActiveTalkTrackId(newId);
          } catch (error) {
            console.error("Failed to create talk track:", error);
            toastError(`Failed to create talk track: ${getErrorMessage(error)}`);
          }
        }}
        onRenameTalkTrack={async (trackId, newTitle) => {
          const trimmedTitle = newTitle.trim();
          if (!trimmedTitle) {
            return;
          }

          const previousTracks = talkTracks;
          setTalkTracks((current) =>
            current.map((track) =>
              track.id === trackId ? { ...track, title: trimmedTitle } : track,
            ),
          );

          try {
            await invoke("update_talk_track_title", {
              id: trackId,
              title: trimmedTitle,
            });
          } catch (error) {
            setTalkTracks(previousTracks);
            console.error("Failed to rename talk track:", error);
            toastError(`Failed to rename talk track: ${getErrorMessage(error)}`);
          }
        }}
        onUpdateTalkTrackIcon={async (trackId, icon) => {
          const previousTracks = talkTracks;
          setTalkTracks((current) =>
            current.map((track) =>
              track.id === trackId ? { ...track, icon } : track,
            ),
          );

          try {
            await invoke("update_talk_track_icon", { id: trackId, icon });
          } catch (error) {
            setTalkTracks(previousTracks);
            console.error("Failed to update talk track icon:", error);
            toastError(`Failed to update talk track icon: ${getErrorMessage(error)}`);
          }
        }}
        onRefreshTalkTracks={() => {
          void onRefreshTalkTracks();
        }}
      />
    </div>
  );
}
