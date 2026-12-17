import { StageIcon as SharedStageIcon, stageIconColorStyle } from "../StageIcon";
import { PriorityIcon } from "../PriorityIcon";
import { CloseIcon } from "../icons";
import type { AccountPriority, StageConfig } from "../../types";
import { PRIORITY_CONFIG } from "../../types";
import type {
  DealValueRange,
  HasPropertyFilter,
  PriorityFilter,
  PropertyFilterOption,
  StageFilter,
  StatusFilter,
} from "./accountFilters";

interface AccountFilterPillsBarProps {
  statusFilters: Set<StatusFilter>;
  stageFilters: Set<StageFilter>;
  priorityFilters: Set<PriorityFilter>;
  dealValueFilters: Set<DealValueRange>;
  propertyFilters: Set<HasPropertyFilter>;
  assigneeFilters: Set<string>;
  assigneeLabelMap: Map<string, string>;
  configuredStageConfigs: StageConfig[];
  noStageLabel: string;
  propertyFilterOptions: PropertyFilterOption[];
  onClearStatusFilters: () => void;
  onClearStageFilters: () => void;
  onClearPriorityFilters: () => void;
  onClearDealValueFilters: () => void;
  onClearPropertyFilters: () => void;
  onClearAssigneeFilters: () => void;
  onClearAll: () => void;
}

export function AccountFilterPillsBar({
  statusFilters,
  stageFilters,
  priorityFilters,
  dealValueFilters,
  propertyFilters,
  assigneeFilters,
  assigneeLabelMap,
  configuredStageConfigs,
  noStageLabel,
  propertyFilterOptions,
  onClearStatusFilters,
  onClearStageFilters,
  onClearPriorityFilters,
  onClearDealValueFilters,
  onClearPropertyFilters,
  onClearAssigneeFilters,
  onClearAll,
}: AccountFilterPillsBarProps) {
  return (
    <div className="accounts-filter-bar">
      {statusFilters.size > 0 && (
        <div className="accounts-filter-pill accounts-filter-pill--grouped">
          <span className="accounts-filter-pill__category">Status</span>
          {statusFilters.size > 1 && <span className="accounts-filter-pill__operator">is any of</span>}
          <span className="accounts-filter-pill__values">
            {statusFilters.size === 1 ? (
              <span className="accounts-filter-pill__single">{Array.from(statusFilters)[0] === "active" ? "Active" : "Cold"}</span>
            ) : (
              <>
                {Array.from(statusFilters).slice(0, 3).map((s) => (
                  <span key={s} className={`accounts-filter-pill__status accounts-filter-pill__status--${s}`}>
                    {s === "active" ? "A" : "C"}
                  </span>
                ))}
                {statusFilters.size > 3 && <span className="accounts-filter-pill__more">+{statusFilters.size - 3}</span>}
                <span className="accounts-filter-pill__count">{statusFilters.size}</span>
              </>
            )}
          </span>
          <button className="accounts-filter-pill__close" onClick={onClearStatusFilters} title="Clear status filters"><CloseIcon width={10} height={10} /></button>
        </div>
      )}

      {stageFilters.size > 0 && (
        <div className="accounts-filter-pill accounts-filter-pill--grouped">
          <span className="accounts-filter-pill__category">Stage</span>
          {stageFilters.size > 1 && <span className="accounts-filter-pill__operator">is any of</span>}
          <span className="accounts-filter-pill__values">
            {stageFilters.size === 1 ? (
              <>
                <span
                  className={`accounts-filter-pill__stage accounts-filter-pill__stage--${Array.from(stageFilters)[0].toLowerCase().replace(/\s+/g, "-")}`}
                >
                  <span style={Array.from(stageFilters)[0] === noStageLabel ? undefined : stageIconColorStyle(Array.from(stageFilters)[0], configuredStageConfigs)}>
                    <SharedStageIcon stage={Array.from(stageFilters)[0]} configs={configuredStageConfigs} size={12} />
                  </span>
                </span>
                <span className="accounts-filter-pill__single">{Array.from(stageFilters)[0]}</span>
              </>
            ) : (
              <>
                {Array.from(stageFilters).slice(0, 3).map((s) => (
                  <span
                    key={s}
                    className={`accounts-filter-pill__stage accounts-filter-pill__stage--${s.toLowerCase().replace(/\s+/g, "-")}`}
                  >
                    <span style={s === noStageLabel ? undefined : stageIconColorStyle(s, configuredStageConfigs)}>
                      <SharedStageIcon stage={s} configs={configuredStageConfigs} size={12} />
                    </span>
                  </span>
                ))}
                {stageFilters.size > 3 && <span className="accounts-filter-pill__more">+{stageFilters.size - 3}</span>}
                <span className="accounts-filter-pill__count">{stageFilters.size}</span>
              </>
            )}
          </span>
          <button className="accounts-filter-pill__close" onClick={onClearStageFilters} title="Clear stage filters"><CloseIcon width={10} height={10} /></button>
        </div>
      )}

      {priorityFilters.size > 0 && (
        <div className="accounts-filter-pill accounts-filter-pill--grouped">
          <span className="accounts-filter-pill__category">Priority</span>
          {priorityFilters.size > 1 && <span className="accounts-filter-pill__operator">is any of</span>}
          <span className="accounts-filter-pill__values">
            {priorityFilters.size === 1 ? (
              <>
                <span style={{ color: Array.from(priorityFilters)[0] === "No Priority" ? "#94a3b8" : PRIORITY_CONFIG[Array.from(priorityFilters)[0] as AccountPriority]?.color }}>
                  <PriorityIcon priority={Array.from(priorityFilters)[0] === "No Priority" ? null : Array.from(priorityFilters)[0]} size={12} />
                </span>
              </>
            ) : (
              <>
                {Array.from(priorityFilters).slice(0, 3).map((p) => (
                  <span key={p} style={{ color: p === "No Priority" ? "#94a3b8" : PRIORITY_CONFIG[p as AccountPriority]?.color }}>
                    <PriorityIcon priority={p === "No Priority" ? null : p} size={12} />
                  </span>
                ))}
                {priorityFilters.size > 3 && <span className="accounts-filter-pill__more">+{priorityFilters.size - 3}</span>}
                <span className="accounts-filter-pill__count">{priorityFilters.size}</span>
              </>
            )}
          </span>
          <button className="accounts-filter-pill__close" onClick={onClearPriorityFilters} title="Clear priority filters"><CloseIcon width={10} height={10} /></button>
        </div>
      )}

      {dealValueFilters.size > 0 && (
        <div className="accounts-filter-pill accounts-filter-pill--grouped">
          <span className="accounts-filter-pill__category">Deal Value</span>
          {dealValueFilters.size > 1 && <span className="accounts-filter-pill__operator">is any of</span>}
          <span className="accounts-filter-pill__values">
            {dealValueFilters.size === 1 ? (
              <span className="accounts-filter-pill__deal-value">{Array.from(dealValueFilters)[0]}</span>
            ) : (
              <>
                {Array.from(dealValueFilters).slice(0, 2).map((d) => (
                  <span key={d} className="accounts-filter-pill__deal-value">{d}</span>
                ))}
                {dealValueFilters.size > 2 && <span className="accounts-filter-pill__more">+{dealValueFilters.size - 2}</span>}
                <span className="accounts-filter-pill__count">{dealValueFilters.size}</span>
              </>
            )}
          </span>
          <button className="accounts-filter-pill__close" onClick={onClearDealValueFilters} title="Clear deal value filters"><CloseIcon width={10} height={10} /></button>
        </div>
      )}

      {propertyFilters.size > 0 && (
        <div className="accounts-filter-pill accounts-filter-pill--grouped">
          <span className="accounts-filter-pill__category">Property</span>
          {propertyFilters.size > 1 && <span className="accounts-filter-pill__operator">is any of</span>}
          <span className="accounts-filter-pill__values">
            {propertyFilters.size === 1 ? (
              <span className="accounts-filter-pill__single">{propertyFilterOptions.find((option) => option.value === Array.from(propertyFilters)[0])?.label ?? "Has Property"}</span>
            ) : (
              <>
                {Array.from(propertyFilters).slice(0, 2).map((p) => (
                  <span key={p} className="accounts-filter-pill__property">{propertyFilterOptions.find((option) => option.value === p)?.shortLabel ?? "Property"}</span>
                ))}
                {propertyFilters.size > 2 && <span className="accounts-filter-pill__more">+{propertyFilters.size - 2}</span>}
                <span className="accounts-filter-pill__count">{propertyFilters.size}</span>
              </>
            )}
          </span>
          <button className="accounts-filter-pill__close" onClick={onClearPropertyFilters} title="Clear property filters"><CloseIcon width={10} height={10} /></button>
        </div>
      )}

      {assigneeFilters.size > 0 && (
        <div className="accounts-filter-pill accounts-filter-pill--grouped">
          <span className="accounts-filter-pill__category">Assignee</span>
          {assigneeFilters.size > 1 && <span className="accounts-filter-pill__operator">is any of</span>}
          <span className="accounts-filter-pill__values">
            {assigneeFilters.size === 1 ? (
              <span className="accounts-filter-pill__single">
                {assigneeLabelMap.get(Array.from(assigneeFilters)[0]) || Array.from(assigneeFilters)[0]}
              </span>
            ) : (
              <>
                {Array.from(assigneeFilters).slice(0, 2).map((assignee) => (
                  <span key={assignee} className="accounts-filter-pill__single">
                    {assigneeLabelMap.get(assignee) || assignee}
                  </span>
                ))}
                {assigneeFilters.size > 2 && <span className="accounts-filter-pill__more">+{assigneeFilters.size - 2}</span>}
                <span className="accounts-filter-pill__count">{assigneeFilters.size}</span>
              </>
            )}
          </span>
          <button className="accounts-filter-pill__close" onClick={onClearAssigneeFilters} title="Clear assignee filters"><CloseIcon width={10} height={10} /></button>
        </div>
      )}

      <button className="accounts-filter-bar__clear" onClick={onClearAll}>
        Clear all
      </button>
    </div>
  );
}
