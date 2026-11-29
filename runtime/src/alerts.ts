export type AlertLevel = "info" | "warn" | "critical";

export interface Alert {
  id: number;
  at: string;
  level: AlertLevel;
  source: "l2" | "l0" | "system";
  text: string;
  read: boolean;
}

/** Messages for the owner, collected until someone reads them through the control status. */
export class AlertLog {
  private readonly items: Alert[] = [];
  private readonly listeners = new Set<(alert: Alert) => void>();
  private nextId = 1;

  push(level: AlertLevel, text: string, source: Alert["source"] = "l2"): Alert {
    const alert: Alert = { id: this.nextId++, at: new Date().toISOString(), level, source, text, read: false };
    this.items.push(alert);
    if (this.items.length > 200) this.items.splice(0, this.items.length - 200);
    for (const listener of this.listeners) listener(alert);
    return alert;
  }

  /** Called after every new alert (the control surface pushes it to open pages right away). */
  onPush(listener: (alert: Alert) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  unread(): Alert[] {
    return this.items.filter((alert) => !alert.read);
  }

  markAllRead(): void {
    for (const alert of this.items) alert.read = true;
  }

  recent(count = 20): Alert[] {
    return this.items.slice(-count);
  }
}
