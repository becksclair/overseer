// The subset consumed by Overseer. The upstream source assumes unchecked
// array indexing, so keep its compiler settings local to this package.
import type { ReactElement } from "react";

export const GLASS_CSS: string;
export function GlassLayer(props: {
  material: "clear" | "tinted";
  tint: number;
  except: string;
  optics: { rimWidth: number; bevel: number; reflection: number; shadow?: number };
  pull: boolean;
}): ReactElement;
