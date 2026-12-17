import type { JSX } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  getEmailNotificationPreferences,
  updateEmailNotificationPreferences,
  type EmailNotificationPreferences,
} from "../../../lib/platform";
import { SettingsGroup, SettingsRow } from "../SettingsPrimitives";

const QUERY_KEY = ["settings", "email-notification-preferences"] as const;

const DEFAULT_PREFERENCES: EmailNotificationPreferences = {
  enabled: true,
  task_assigned: true,
  account_comments: true,
};

export function NotificationsSection(): JSX.Element {
  const queryClient = useQueryClient();
  const preferencesQuery = useQuery({
    queryKey: QUERY_KEY,
    queryFn: getEmailNotificationPreferences,
  });
  const preferences = preferencesQuery.data ?? DEFAULT_PREFERENCES;

  const updateMutation = useMutation({
    mutationFn: updateEmailNotificationPreferences,
    onMutate: async (next) => {
      await queryClient.cancelQueries({ queryKey: QUERY_KEY });
      const previous = queryClient.getQueryData<EmailNotificationPreferences>(QUERY_KEY);
      queryClient.setQueryData(QUERY_KEY, next);
      return { previous };
    },
    onError: (_error, _next, context) => {
      queryClient.setQueryData(
        QUERY_KEY,
        context?.previous ?? DEFAULT_PREFERENCES,
      );
      toast.error("Couldn’t save email notification settings");
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(QUERY_KEY, saved);
    },
  });

  const save = (next: EmailNotificationPreferences) => {
    updateMutation.mutate(next);
  };
  const disabled = !preferencesQuery.isSuccess || updateMutation.isPending;

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Notifications</h1>
        <p>Choose which collaboration updates Ida sends to your inbox.</p>
      </div>

      <div className="settings-card">
        <SettingsGroup
          heading="Email"
          description="These preferences apply to your account across every Ida workspace."
        >
          <SettingsRow
            title="Email notifications"
            description="Allow Ida to send collaboration notifications by email."
          >
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={preferences.enabled}
                onChange={(event) =>
                  save({ ...preferences, enabled: event.target.checked })
                }
                disabled={disabled}
              />
              <span className="settings-toggle-slider" />
            </label>
          </SettingsRow>

          <SettingsRow
            title="Task assignments"
            description="Email me when a teammate assigns a task to me."
          >
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={preferences.task_assigned}
                onChange={(event) =>
                  save({ ...preferences, task_assigned: event.target.checked })
                }
                disabled={
                  !preferences.enabled ||
                  disabled
                }
              />
              <span className="settings-toggle-slider" />
            </label>
          </SettingsRow>

          <SettingsRow
            title="Account comments"
            description="Email me when someone comments on an account assigned to me."
          >
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={preferences.account_comments}
                onChange={(event) =>
                  save({ ...preferences, account_comments: event.target.checked })
                }
                disabled={
                  !preferences.enabled ||
                  disabled
                }
              />
              <span className="settings-toggle-slider" />
            </label>
          </SettingsRow>
        </SettingsGroup>
      </div>

      {preferencesQuery.isError ? (
        <p className="settings-help">
          Email preferences couldn’t be loaded. Your saved settings have not changed.
          {" "}<button type="button" onClick={() => void preferencesQuery.refetch()}>Retry</button>
        </p>
      ) : null}
    </div>
  );
}
