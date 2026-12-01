import type { CaseTimelineGroup } from "../types/schema";

export function timelineChildren(groups: CaseTimelineGroup[] | undefined, parentId: string | null): CaseTimelineGroup[] {
  return (groups ?? []).filter((group) => (group.parentId ?? null) === parentId);
}

export function timelineDescendants(groups: CaseTimelineGroup[] | undefined, rootId: string): CaseTimelineGroup[] {
  const all = groups ?? [];
  const result: CaseTimelineGroup[] = [];
  const queue = [rootId];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of all) {
      if ((child.parentId ?? null) !== parent || seen.has(child.id)) continue;
      seen.add(child.id);
      result.push(child);
      queue.push(child.id);
    }
  }
  return result;
}

export function timelineDepth(groups: CaseTimelineGroup[] | undefined, group: CaseTimelineGroup): number {
  const all = groups ?? [];
  let depth = 0;
  let current: CaseTimelineGroup | undefined = group;
  const seen = new Set<string>();
  while (current?.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    current = all.find((item) => item.id === current?.parentId);
    if (current) depth += 1;
  }
  return depth;
}

export function effectiveTimelineMomentIds(groups: CaseTimelineGroup[] | undefined, group: CaseTimelineGroup): string[] {
  return Array.from(new Set([...group.momentIds, ...timelineDescendants(groups, group.id).flatMap((child) => child.momentIds)]));
}
