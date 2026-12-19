import table from "./vscode-icons.json";

interface IconTable {
  file: number;
  folder: number;
  // The icons' SVG names (public/file-icons/<name>.svg).
  icons: string[];
  names: Record<string, number>;
  exts: Record<string, number>;
  folders: Record<string, number>;
}
const TABLE = table as IconTable;

function lookup(map: Record<string, number>, key: string): number | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

// The icon vscode-icons gives a file or folder in VS Code: a file by its
// name, its longest extension, its language (folded into both by
// scripts/vscode-icons.ts), else the default one; a folder by its name.
export function fileIconName(name: string, dir = false): string {
  const base = (name.replace(/\/+$/, "").split("/").pop() ?? name).toLowerCase();
  if (dir) return TABLE.icons[lookup(TABLE.folders, base) ?? TABLE.folder];
  let i = lookup(TABLE.names, base);
  const parts = base.split(".");
  for (let k = 1; i === undefined && k < parts.length; k++)
    i = lookup(TABLE.exts, parts.slice(k).join("."));
  return TABLE.icons[i ?? TABLE.file];
}

export function FileIcon({ name, dir = false }: { name: string; dir?: boolean }) {
  return (
    <img
      className="file-icon"
      src={`file-icons/${fileIconName(name, dir)}.svg`}
      alt=""
      width={16}
      height={16}
      draggable={false}
    />
  );
}
