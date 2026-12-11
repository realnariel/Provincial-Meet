import { memo, useRef, useState } from "react";
import { districtsForTeam } from "./districts";
import type { Qualifier, Team } from "./types";

export function collectSchoolOptions(rows: Pick<Qualifier, "school">[]): string[] {
  const names = new Map<string, string>();
  for (const row of rows) {
    const school = row.school?.trim().replace(/\s+/g, " ");
    if (!school) continue;
    const key = school.toLocaleLowerCase();
    if (!names.has(key)) names.set(key, school);
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

export const DistrictField = memo(function DistrictField({
  team,
  teams,
  value,
  onChange,
  label,
}: {
  team: string | null;
  teams: Team[];
  value: string;
  onChange: (value: string) => void;
  label: string;
}) {
  const districts = districtsForTeam(team, teams);
  const [manualTeam, setManualTeam] = useState<string | null>(null);
  if (!districts) {
    return (
      <input
        aria-label={label}
        value={value}
        placeholder="District"
        onChange={(change) => onChange(change.target.value)}
      />
    );
  }
  const manual = manualTeam === team || Boolean(value && !districts.includes(value));
  return (
    <div className="district-field">
      <select
        aria-label={label}
        value={manual ? "__manual__" : value}
        onChange={(change) => {
          const selected = change.target.value;
          setManualTeam(selected === "__manual__" ? team : null);
          onChange(selected === "__manual__" ? "" : selected);
        }}
      >
        <option value="">Select district</option>
        {districts.map((district) => (
          <option key={district} value={district}>
            {district}
          </option>
        ))}
        <option value="__manual__">Enter district manually</option>
      </select>
      {manual && (
        <input
          aria-label={`Manual ${label}`}
          value={value}
          placeholder="Type district name"
          onChange={(change) => {
            setManualTeam(team);
            onChange(change.target.value);
          }}
        />
      )}
    </div>
  );
});

export const SchoolField = memo(function SchoolField({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listId = `${id}-suggestions`;
  const query = value.trim().toLocaleLowerCase();
  const matches =
    open && query.length >= 2
      ? options
          .filter(
            (name) =>
              name.toLocaleLowerCase().includes(query) &&
              name.toLocaleLowerCase() !== query,
          )
          .slice(0, 8)
      : [];

  function choose(name: string) {
    onChange(name);
    setOpen(false);
    setActive(-1);
    requestAnimationFrame(() => {
      input.current?.focus();
    });
  }

  return (
    <div
      className="winner-name-field school-name-field"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <input
        id={id}
        ref={input}
        aria-label={label}
        placeholder="School name"
        value={value}
        aria-autocomplete="list"
        aria-controls={listId}
        aria-activedescendant={
          active >= 0 && matches[active] ? `${listId}-${active}` : undefined
        }
        onChange={(event) => {
          onChange(event.target.value);
          setActive(-1);
          setOpen(true);
        }}
        onFocus={() => {
          setActive(-1);
          setOpen(true);
        }}
        onClick={() => {
          setActive(-1);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setOpen(false);
            setActive(-1);
            return;
          }
          if (!matches.length) return;
          if ((event.key === "Tab" || event.key === "Enter") && active >= 0) {
            event.preventDefault();
            choose(matches[active]);
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setActive(
              (index) =>
                (index + (event.key === "ArrowDown" ? 1 : -1) + matches.length) %
                matches.length,
            );
          }
        }}
      />
      {matches.length > 0 && (
        <div
          id={listId}
          className="winner-name-suggestions"
          role="listbox"
          aria-label="Recorded school names"
        >
          {matches.map((name, index) => (
            <button
              key={name}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              aria-selected={active === index}
              className={active === index ? "active" : ""}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(name)}
            >
              {name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
});
