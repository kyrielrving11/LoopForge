/** Size of the serialized MCP CallToolResult, including the encoded inner
 * JSON, annotations and cursor. The transport's request ID is caller-owned. */
export declare function pageBytes(page: Record<string, unknown>): number;
/** Stateless, exact-query pagination. Authorization and branch selection must
 * run on every read before locating a cursor. Oversized rows are lossless
 * JSON fragments, split only between Unicode code points. */
export declare function readPage(common: {
    snapshotRef: string;
    view: string;
}, query: {
    cursor?: string;
    pageSize?: number;
}, rows: unknown[], gaps?: {
    reason: string;
}[], maxToolResultBytes?: number, cursorScope?: string): Record<string, unknown>;
//# sourceMappingURL=read-page.d.ts.map