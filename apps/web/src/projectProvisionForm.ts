export function suggestedProjectName(repository: string): string {
  const source = repository.trim().replace(/\/+$/, "");
  if (!source) return "";
  const segment = source.split(/[/:]/).at(-1) ?? "";
  return segment.replace(/\.git$/i, "");
}

export function projectDestination(root: string, name: string): string {
  const parent = root.replace(/\/+$/, "");
  return name ? `${parent}/${name}` : parent;
}
