// client/edge-lane.ts — what a lane offers the key that moves an edge (widgets/key-drag.ts).
//
// Types only. It must not know what an edge is on either lane, or how a move is saved.

export interface EdgeLane {
  canvas: "fold" | "src";
  /** take the edge by the pointer; false when there is none, or it can't be moved */
  lift: (e: MouseEvent) => boolean;
  move: (e: MouseEvent) => void;
  drop: () => void;
  cancel: () => void;
}
