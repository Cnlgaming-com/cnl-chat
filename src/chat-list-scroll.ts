/** A row of a scrolling list, measured from the top of the list's content. */
export interface ListRowBox {
    id: string;
    /** What the list is sorted by. A row with another key than before has moved. */
    key: string;
    top: number;
    height: number;
}

/**
 * Where to scroll after rows were added or moved. At the top the list stays at the top. Further down,
 * the first visible row that did not move keeps its place on screen, so the list never follows a row
 * that jumped to the top.
 */
export function keepListPlace(scrollTop: number, before: readonly ListRowBox[], after: readonly ListRowBox[]): number {
    if (scrollTop <= 0) {
        return 0;
    }

    const now = new Map(after.map(row => [row.id, row]));

    for (const row of before) {
        const current = now.get(row.id);

        if (row.top + row.height > scrollTop && current?.key === row.key) {
            return Math.max(0, scrollTop + current.top - row.top);
        }
    }

    return scrollTop;
}
