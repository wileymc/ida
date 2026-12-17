import { useState, type JSX } from "react";
import { SharedPill } from "../../shared/SharedPill";
import {
  readShowCalendarWeekends,
  writeShowCalendarWeekends,
} from "../../../utils/calendarViewPreferences";

interface SyncStatus {
  is_syncing: boolean;
  last_synced_at: number;
  last_error: string | null;
  calendar_sync_enabled: boolean;
}

interface CalendarMetricsConfig {
  includeInternalMeetings: boolean;
  includePartnerMeetings: boolean;
  includeExternalMeetings: boolean;
  includeUnacceptedInternalMeetings: boolean;
  includeUnacceptedPartnerMeetings: boolean;
  includeUnacceptedExternalMeetings: boolean;
}

interface CalendarLookaheadConfig {
  includeInternalMeetings: boolean;
  includePartnerMeetings: boolean;
  includeExternalMeetings: boolean;
  includeUnacceptedInternalMeetings: boolean;
  includeUnacceptedPartnerMeetings: boolean;
  includeUnacceptedExternalMeetings: boolean;
}

interface CalendarDomainRulesConfig {
  internalDomains: string[];
  partnerDomains: string[];
  ignoredDomains: string[];
}

interface CalendarSectionProps {
  userInfoEmail?: string;
  syncStatus: SyncStatus | null;
  isSyncStatusLoading: boolean;
  isCalendarSyncToggleDisabled?: boolean;
  calendarMetricsConfig: CalendarMetricsConfig;
  setCalendarMetricsConfig: (
    updater: (previous: CalendarMetricsConfig) => CalendarMetricsConfig
  ) => void;
  calendarLookaheadConfig: CalendarLookaheadConfig;
  setCalendarLookaheadConfig: (
    updater: (previous: CalendarLookaheadConfig) => CalendarLookaheadConfig
  ) => void;
  calendarDomainRulesConfig: CalendarDomainRulesConfig;
  setCalendarDomainRulesConfig: (
    updater: (previous: CalendarDomainRulesConfig) => CalendarDomainRulesConfig
  ) => void;
  onToggleCalendarSync: (enabled: boolean) => void;
}

interface CalendarAudienceRuleRowProps {
  title: string;
  description: string;
  enabled: boolean;
  includeUnconfirmed: boolean;
  enableLabel: string;
  onEnabledChange: (enabled: boolean) => void;
  onIncludeUnconfirmedChange: (includeUnconfirmed: boolean) => void;
}

function CalendarAudienceRuleRow({
  title,
  description,
  enabled,
  includeUnconfirmed,
  enableLabel,
  onEnabledChange,
  onIncludeUnconfirmedChange,
}: CalendarAudienceRuleRowProps): JSX.Element {
  return (
    <div className={`settings-item settings-calendar-rule ${!enabled ? "is-disabled" : ""}`}>
      <div className="settings-calendar-rule__header">
        <div className="settings-calendar-rule__body">
          <div className="settings-item-title">{title}</div>
          <p className="settings-item-description">{description}</p>
          <div className="settings-calendar-rule__status">
            <div
              className="settings-calendar-rule__segmented"
              role="radiogroup"
              aria-label={`${title} invite status filter`}
              aria-disabled={!enabled}
            >
              <button
                type="button"
                className={`settings-calendar-rule__segment ${!includeUnconfirmed ? "is-selected" : ""}`}
                role="radio"
                aria-checked={!includeUnconfirmed}
                disabled={!enabled}
                onClick={() => onIncludeUnconfirmedChange(false)}
              >
                Accepted only
              </button>
              <button
                type="button"
                className={`settings-calendar-rule__segment ${includeUnconfirmed ? "is-selected" : ""}`}
                role="radio"
                aria-checked={includeUnconfirmed}
                disabled={!enabled}
                onClick={() => onIncludeUnconfirmedChange(true)}
              >
                Unconfirmed
              </button>
            </div>
          </div>
        </div>
        <label className="settings-toggle">
          <input
            type="checkbox"
            checked={enabled}
            aria-label={enableLabel}
            onChange={(event) => onEnabledChange(event.target.checked)}
          />
          <span className="settings-toggle-slider" />
        </label>
      </div>
    </div>
  );
}

export function CalendarSection({
  userInfoEmail,
  syncStatus,
  isSyncStatusLoading,
  isCalendarSyncToggleDisabled = false,
  calendarMetricsConfig,
  setCalendarMetricsConfig,
  calendarLookaheadConfig,
  setCalendarLookaheadConfig,
  calendarDomainRulesConfig,
  setCalendarDomainRulesConfig,
  onToggleCalendarSync,
}: CalendarSectionProps): JSX.Element {
  const [internalDomainInput, setInternalDomainInput] = useState("");
  const [partnerDomainInput, setPartnerDomainInput] = useState("");
  const [ignoredDomainInput, setIgnoredDomainInput] = useState("");
  const [showWeekends, setShowWeekends] = useState(readShowCalendarWeekends);

  const normalizePartnerDomain = (value: string): string | null => {
    const normalized = value
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .replace(/\/.*$/, "");
    return normalized.length > 0 && normalized.includes(".") ? normalized : null;
  };

  const addInternalDomains = () => {
    const nextDomains = internalDomainInput
      .split(/[,\n;]/)
      .map(normalizePartnerDomain)
      .filter((domain): domain is string => Boolean(domain));
    if (nextDomains.length === 0) {
      setInternalDomainInput("");
      return;
    }
    setCalendarDomainRulesConfig((previous) => {
      const domains = [...previous.internalDomains];
      nextDomains.forEach((domain) => {
        if (!domains.includes(domain)) domains.push(domain);
      });
      return { ...previous, internalDomains: domains };
    });
    setInternalDomainInput("");
  };

  const removeInternalDomain = (domain: string) => {
    setCalendarDomainRulesConfig((previous) => ({
      ...previous,
      internalDomains: previous.internalDomains.filter((value) => value !== domain),
    }));
  };

  const addPartnerDomains = () => {
    const nextDomains = partnerDomainInput
      .split(/[,\n;]/)
      .map(normalizePartnerDomain)
      .filter((domain): domain is string => Boolean(domain));
    if (nextDomains.length === 0) {
      setPartnerDomainInput("");
      return;
    }
    setCalendarDomainRulesConfig((previous) => {
      const domains = [...previous.partnerDomains];
      nextDomains.forEach((domain) => {
        if (!domains.includes(domain)) domains.push(domain);
      });
      return { ...previous, partnerDomains: domains };
    });
    setPartnerDomainInput("");
  };

  const removePartnerDomain = (domain: string) => {
    setCalendarDomainRulesConfig((previous) => ({
      ...previous,
      partnerDomains: previous.partnerDomains.filter((value) => value !== domain),
    }));
  };

  const addIgnoredDomains = () => {
    const nextDomains = ignoredDomainInput
      .split(/[,\n;]/)
      .map(normalizePartnerDomain)
      .filter((domain): domain is string => Boolean(domain));
    if (nextDomains.length === 0) {
      setIgnoredDomainInput("");
      return;
    }
    setCalendarDomainRulesConfig((previous) => {
      const domains = [...previous.ignoredDomains];
      nextDomains.forEach((domain) => {
        if (!domains.includes(domain)) domains.push(domain);
      });
      return { ...previous, ignoredDomains: domains };
    });
    setIgnoredDomainInput("");
  };

  const removeIgnoredDomain = (domain: string) => {
    setCalendarDomainRulesConfig((previous) => ({
      ...previous,
      ignoredDomains: previous.ignoredDomains.filter((value) => value !== domain),
    }));
  };

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Calendar</h1>
        <p>Control calendar display, event syncing, and account lookahead linking.</p>
      </div>

      <div className="settings-card settings-calendar-view-card" id="calendar-view-settings">
        <div className="settings-group" role="group" aria-labelledby="calendar-view-heading">
          <p id="calendar-view-heading" className="settings-group-label">Calendar view</p>
          <p className="settings-group-description">
            Choose how the Meetings calendar is displayed on this device.
          </p>
        </div>
        <div className="settings-item">
          <div>
            <div className="settings-item-title">Show weekends</div>
            <p className="settings-item-description">
              Include Saturday and Sunday in Month and Week views.
            </p>
          </div>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={showWeekends}
              aria-label="Show weekends in calendar views"
              onChange={(event) => {
                const nextValue = event.target.checked;
                setShowWeekends(nextValue);
                writeShowCalendarWeekends(nextValue);
              }}
            />
            <span className="settings-toggle-slider" />
          </label>
        </div>
      </div>

      {!userInfoEmail ? (
        <div className="settings-card">
          <div className="settings-empty">
            <p>Sign in to configure calendar settings.</p>
          </div>
        </div>
      ) : (
        <div className="settings-card">
          <div className="settings-item settings-item--calendar-sync">
            <div>
              <div className="settings-item-title">Enable Google Calendar Sync</div>
              <p className="settings-item-description">
                Ida can sync your Google Calendar meetings and automatically create accounts, sessions, and more based on your schedule. Filters below stay saved and apply when re-enabled.
              </p>
            </div>
            <label className="settings-toggle">
              <input
                type="checkbox"
                checked={Boolean(syncStatus?.calendar_sync_enabled)}
                onChange={(event) => onToggleCalendarSync(event.target.checked)}
                disabled={isSyncStatusLoading || isCalendarSyncToggleDisabled}
              />
              <span className="settings-toggle-slider" />
            </label>
          </div>

          <div>
            <div className="settings-group settings-group--lookahead" role="group" aria-labelledby="calendar-lookahead-linking-heading">
              <p id="calendar-lookahead-linking-heading" className="settings-group-label">Lookahead</p>
              <p className="settings-group-description">
                Choose which meetings can create accounts or sessions, then choose whether only accepted invites count.
              </p>
            </div>

            <CalendarAudienceRuleRow
              title="External meetings"
              description="Create accounts and sessions for meetings with non-workspace attendee domains that are not configured as partners. Ida may create accounts for previously unknown domains."
              enabled={calendarLookaheadConfig.includeExternalMeetings}
              includeUnconfirmed={calendarLookaheadConfig.includeUnacceptedExternalMeetings}
              enableLabel="Create accounts and meetings for external events"
              onEnabledChange={(checked) => {
                setCalendarLookaheadConfig((previous) => ({
                  ...previous,
                  includeExternalMeetings: checked,
                }));
              }}
              onIncludeUnconfirmedChange={(includeUnconfirmed) => {
                setCalendarLookaheadConfig((previous) => ({
                  ...previous,
                  includeUnacceptedExternalMeetings: includeUnconfirmed,
                }));
              }}
            />

            <CalendarAudienceRuleRow
              title="Internal meetings"
              description="Create sessions for meetings with only workspace attendees. Ida does not create accounts from internal attendee domains."
              enabled={calendarLookaheadConfig.includeInternalMeetings}
              includeUnconfirmed={calendarLookaheadConfig.includeUnacceptedInternalMeetings}
              enableLabel="Create meetings for internal events"
              onEnabledChange={(checked) => {
                setCalendarLookaheadConfig((previous) => ({
                  ...previous,
                  includeInternalMeetings: checked,
                }));
              }}
              onIncludeUnconfirmedChange={(includeUnconfirmed) => {
                setCalendarLookaheadConfig((previous) => ({
                  ...previous,
                  includeUnacceptedInternalMeetings: includeUnconfirmed,
                }));
              }}
            />

            <CalendarAudienceRuleRow
              title="Partner meetings"
              description="Create partner accounts and sessions for meetings with configured partner domains."
              enabled={calendarLookaheadConfig.includePartnerMeetings}
              includeUnconfirmed={calendarLookaheadConfig.includeUnacceptedPartnerMeetings}
              enableLabel="Create accounts and meetings for partner events"
              onEnabledChange={(checked) => {
                setCalendarLookaheadConfig((previous) => ({
                  ...previous,
                  includePartnerMeetings: checked,
                }));
              }}
              onIncludeUnconfirmedChange={(includeUnconfirmed) => {
                setCalendarLookaheadConfig((previous) => ({
                  ...previous,
                  includeUnacceptedPartnerMeetings: includeUnconfirmed,
                }));
              }}
            />

            <div className="settings-group settings-group--domain-rules" role="group" aria-labelledby="calendar-domain-rules-heading">
              <p id="calendar-domain-rules-heading" className="settings-group-label">Domain rules</p>
              <p className="settings-group-description">
                Shared rules for classifying internal and partner meetings and excluding ignored domains across lookahead and analytics.
              </p>
            </div>

            <div className="settings-item settings-item--stacked">
              <div>
                <div className="settings-item-title">Internal domains</div>
                <p className="settings-item-description">
                  Meetings with these domains count as internal, alongside your own workspace domain. Use this for additional company domains, subsidiaries, or acquisitions.
                </p>
              </div>
              <div className="settings-domain-list-editor">
                <div className="settings-domain-list-editor__input-row">
                  <input
                    className="docs-domain-input"
                    type="text"
                    value={internalDomainInput}
                    placeholder="subsidiary.com, acquired.co"
                    onChange={(event) => setInternalDomainInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addInternalDomains();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="settings-secondary-button"
                    onClick={addInternalDomains}
                    disabled={!internalDomainInput.trim()}
                  >
                    Add
                  </button>
                </div>
                {calendarDomainRulesConfig.internalDomains.length > 0 && (
                  <div className="settings-domain-list-editor__chips">
                    {calendarDomainRulesConfig.internalDomains.map((domain) => (
                      <SharedPill
                        key={domain}
                        className="settings-domain-pill"
                        onRemove={() => removeInternalDomain(domain)}
                        removeLabel={`Remove ${domain}`}
                        title={`Remove ${domain}`}
                      >
                        {domain}
                      </SharedPill>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="settings-item settings-item--stacked">
              <div>
                <div className="settings-item-title">Partner domains</div>
                <p className="settings-item-description">
                  Meetings with these domains count as partner meetings instead of external meetings.
                </p>
              </div>
              <div className="settings-domain-list-editor">
                <div className="settings-domain-list-editor__input-row">
                  <input
                    className="docs-domain-input"
                    type="text"
                    value={partnerDomainInput}
                    placeholder="example.com, agency.co"
                    onChange={(event) => setPartnerDomainInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addPartnerDomains();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="settings-secondary-button"
                    onClick={addPartnerDomains}
                    disabled={!partnerDomainInput.trim()}
                  >
                    Add
                  </button>
                </div>
                {calendarDomainRulesConfig.partnerDomains.length > 0 && (
                  <div className="settings-domain-list-editor__chips">
                    {calendarDomainRulesConfig.partnerDomains.map((domain) => (
                      <SharedPill
                        key={domain}
                        className="settings-domain-pill"
                        onRemove={() => removePartnerDomain(domain)}
                        removeLabel={`Remove ${domain}`}
                        title={`Remove ${domain}`}
                      >
                        {domain}
                      </SharedPill>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="settings-item settings-item--stacked">
              <div>
                <div className="settings-item-title">Ignored domains</div>
                <p className="settings-item-description">
                  Domains here are ignored when Ida classifies meetings for account/session creation and calendar metrics.
                </p>
              </div>
              <div className="settings-domain-list-editor">
                <div className="settings-domain-list-editor__input-row">
                  <input
                    className="docs-domain-input"
                    type="text"
                    value={ignoredDomainInput}
                    placeholder="recruiter.com, vendor.co"
                    onChange={(event) => setIgnoredDomainInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addIgnoredDomains();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="settings-secondary-button"
                    onClick={addIgnoredDomains}
                    disabled={!ignoredDomainInput.trim()}
                  >
                    Add
                  </button>
                </div>
                {calendarDomainRulesConfig.ignoredDomains.length > 0 && (
                  <div className="settings-domain-list-editor__chips">
                    {calendarDomainRulesConfig.ignoredDomains.map((domain) => (
                      <SharedPill
                        key={domain}
                        className="settings-domain-pill"
                        onRemove={() => removeIgnoredDomain(domain)}
                        removeLabel={`Remove ${domain}`}
                        title={`Remove ${domain}`}
                      >
                        {domain}
                      </SharedPill>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="settings-group settings-group--analytics" role="group" aria-labelledby="calendar-metrics-filters-heading">
              <p id="calendar-metrics-filters-heading" className="settings-group-label">Analytics</p>
              <p className="settings-group-description">
                Choose which meetings count in analytics, then choose whether only accepted invites count.
              </p>
            </div>

            <CalendarAudienceRuleRow
              title="External meetings"
              description="Count meetings with non-workspace attendee domains that are not configured as partners."
              enabled={calendarMetricsConfig.includeExternalMeetings}
              includeUnconfirmed={calendarMetricsConfig.includeUnacceptedExternalMeetings}
              enableLabel="Count external meetings in analytics"
              onEnabledChange={(checked) => {
                setCalendarMetricsConfig((previous) => ({
                  ...previous,
                  includeExternalMeetings: checked,
                }));
              }}
              onIncludeUnconfirmedChange={(includeUnconfirmed) => {
                setCalendarMetricsConfig((previous) => ({
                  ...previous,
                  includeUnacceptedExternalMeetings: includeUnconfirmed,
                }));
              }}
            />

            <CalendarAudienceRuleRow
              title="Internal meetings"
              description="Count meetings with only workspace attendees."
              enabled={calendarMetricsConfig.includeInternalMeetings}
              includeUnconfirmed={calendarMetricsConfig.includeUnacceptedInternalMeetings}
              enableLabel="Count internal meetings in analytics"
              onEnabledChange={(checked) => {
                setCalendarMetricsConfig((previous) => ({
                  ...previous,
                  includeInternalMeetings: checked,
                }));
              }}
              onIncludeUnconfirmedChange={(includeUnconfirmed) => {
                setCalendarMetricsConfig((previous) => ({
                  ...previous,
                  includeUnacceptedInternalMeetings: includeUnconfirmed,
                }));
              }}
            />

            <CalendarAudienceRuleRow
              title="Partner meetings"
              description="Count meetings where every non-workspace attendee domain is configured as a partner."
              enabled={calendarMetricsConfig.includePartnerMeetings}
              includeUnconfirmed={calendarMetricsConfig.includeUnacceptedPartnerMeetings}
              enableLabel="Count partner meetings in analytics"
              onEnabledChange={(checked) => {
                setCalendarMetricsConfig((previous) => ({
                  ...previous,
                  includePartnerMeetings: checked,
                }));
              }}
              onIncludeUnconfirmedChange={(includeUnconfirmed) => {
                setCalendarMetricsConfig((previous) => ({
                  ...previous,
                  includeUnacceptedPartnerMeetings: includeUnconfirmed,
                }));
              }}
            />
          </div>

          <p className="settings-help settings-calendar-help">
            Changes save automatically on this device.
            Defaults: analytics count accepted meetings; lookahead creates partner and external sessions, including unconfirmed invites. Internal lookahead stays off until enabled.
          </p>
        </div>
      )}
    </div>
  );
}
