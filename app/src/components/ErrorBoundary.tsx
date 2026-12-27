import { Component, type ReactNode, useLayoutEffect } from "react";
import { coverWindow } from "@/lib/windowCover";
import { Button, EmptyState } from "./ui";

/**
 * Stands in the place of a view that cannot show, and hides what the user would see there
 * (`windowCover.ts`); not when that view is one `pane` of a workspace's: its conversation may show in the other.
 */
export function StandIn({ pane = false, children }: { pane?: boolean; children: ReactNode }) {
  useLayoutEffect(() => (pane ? undefined : coverWindow()), [pane]);
  return children;
}

/** Keeps a rendering bug in one view from blanking the whole window; `pane` as in `StandIn`. */
export class ErrorBoundary extends Component<{ children: ReactNode; pane?: boolean }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error("view crashed", error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <StandIn pane={this.props.pane}>
        <EmptyState title="This view crashed">
          <div className="selectable font-mono text-[11.5px]">{this.state.error.message}</div>
          <div className="mt-3">
            <Button size="sm" onClick={() => this.setState({ error: null })}>
              Try again
            </Button>
          </div>
        </EmptyState>
      </StandIn>
    );
  }
}
