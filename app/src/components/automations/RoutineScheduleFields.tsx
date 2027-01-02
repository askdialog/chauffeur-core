import type { RoutineSchedule } from "@chauffeur/protocol";
import { DAYS } from "@/lib/routines";
import { Button, cx, Select, selectFieldClass } from "../ui";

const field = "rounded border border-line bg-raised px-2 py-1 text-fg";

export function RoutineScheduleFields({
  schedule,
  change,
}: {
  schedule: RoutineSchedule;
  change: (schedule: RoutineSchedule) => void;
}) {
  const mode = schedule.every_minutes != null ? "minutes" : schedule.every_days != null ? "days" : "week";
  function cadence(value: typeof mode) {
    const times = schedule.times.length ? schedule.times : ["08:00"];
    if (value === "minutes") change({ every_minutes: 10, days: [], times: [] });
    else if (value === "days") {
      const now = new Date();
      const from = [
        now.getFullYear(),
        String(now.getMonth() + 1).padStart(2, "0"),
        String(now.getDate()).padStart(2, "0"),
      ].join("-");
      change({ every_days: 1, from, days: [], times });
    } else change({ days: [...DAYS], times });
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <div className="flex items-center gap-1.5">
        Repeat
        <Select
          autoFocus
          title="Repeat"
          className={cx(selectFieldClass, "!w-auto !bg-raised")}
          value={mode}
          options={[
            { value: "week", label: "On selected days" },
            { value: "days", label: "Every N days" },
            { value: "minutes", label: "Every N minutes" },
          ]}
          onChange={cadence}
        />
      </div>
      {mode === "minutes" ? (
        <label>
          Every{" "}
          <input
            className={field}
            aria-label="Minutes between runs"
            type="number"
            min="1"
            value={schedule.every_minutes || ""}
            onChange={(e) => change({ ...schedule, every_minutes: Number(e.target.value) })}
          />{" "}
          minutes
        </label>
      ) : (
        <>
          {mode === "days" ? (
            <div className="flex flex-wrap gap-2">
              <label>
                Every{" "}
                <input
                  aria-label="Days between runs"
                  className={field}
                  type="number"
                  min="1"
                  max="366"
                  value={schedule.every_days || ""}
                  onChange={(e) => change({ ...schedule, every_days: Number(e.target.value) })}
                />{" "}
                days
              </label>
              <label>
                Starting{" "}
                <input
                  className={field}
                  type="date"
                  value={schedule.from ?? ""}
                  onChange={(e) => change({ ...schedule, from: e.target.value })}
                />
              </label>
            </div>
          ) : (
            <div className="flex flex-wrap gap-1" role="group" aria-label="Days of the week">
              {DAYS.map((day) => (
                <Button
                  key={day}
                  size="xs"
                  aria-pressed={schedule.days.includes(day)}
                  variant={schedule.days.includes(day) ? "primary" : "secondary"}
                  onClick={() =>
                    change({
                      ...schedule,
                      days: DAYS.filter((d) => (d === day ? !schedule.days.includes(d) : schedule.days.includes(d))),
                    })
                  }
                >
                  {day}
                </Button>
              ))}
            </div>
          )}
          {schedule.times.map((time, i) => (
            <div key={i} className="flex items-center gap-2">
              <label>
                Time{" "}
                <input
                  aria-label={`Time ${i + 1}`}
                  className={field}
                  type="time"
                  value={time}
                  onChange={(e) =>
                    change({ ...schedule, times: schedule.times.map((t, j) => (i === j ? e.target.value : t)) })
                  }
                />
              </label>
              <span className="text-muted">Local time</span>
              {schedule.times.length > 1 && (
                <Button
                  size="xs"
                  aria-label={`Remove time ${i + 1}`}
                  onClick={() => change({ ...schedule, times: schedule.times.filter((_, j) => i !== j) })}
                >
                  Remove
                </Button>
              )}
            </div>
          ))}
          <Button size="xs" onClick={() => change({ ...schedule, times: [...schedule.times, ""] })}>
            Add time
          </Button>
        </>
      )}
    </div>
  );
}
