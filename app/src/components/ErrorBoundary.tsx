// Catches a render error so one broken part (a bad video URL, say) shows a
// message instead of leaving the whole window black.
import { Component, type ReactNode } from "react";
import { reportUiError } from "../lib/diag";

interface Props {
  /** Shown instead of the children after an error; gets a reset callback. */
  fallback: (error: Error, reset: () => void) => ReactNode;
  /** Changing this clears the error (e.g. a new video URL). */
  resetKey?: unknown;
  children: ReactNode;
}

interface State {
  error: Error | null;
  key: unknown;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, key: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null;
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error("UI error:", error, info.componentStack);
    reportUiError(error.message, `${error.stack ?? ""}\n${info.componentStack ?? ""}`);
  }

  render() {
    if (this.state.error) return this.props.fallback(this.state.error, () => this.setState({ error: null }));
    return this.props.children;
  }
}
