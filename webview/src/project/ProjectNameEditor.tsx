import { useState } from "react";
import { NameInput } from "./NameInput";

export function ProjectName({
  name,
  onRename,
}: {
  name: string;
  onRename: (name: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  if (!editing) {
    return (
      <button className="bp-name" title="Rename" onClick={() => setEditing(true)}>
        {name}
      </button>
    );
  }
  return (
    <NameInput
      name={name}
      label="Project name"
      className="bp-name-input"
      onDone={(renamed) => {
        setEditing(false);
        if (renamed) onRename(renamed);
      }}
    />
  );
}
