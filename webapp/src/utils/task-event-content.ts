/** Runtime guard for task events that carry user-visible Markdown content. */
export function hasTaskEventContent(event: object): event is object & { content: string } {
  return 'content' in event && typeof event.content === 'string' && event.content.trim().length > 0
}
