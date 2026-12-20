/** Lives on the dispatcher, never on the persisted session. Count cached input too:
 * it still consumes context, even when it is billed at a different rate. */
export class WorkerBudget {
  spent = 0;
  private last = 0;
  private first = 0;
  constructor(readonly limit: number | undefined) {}

  record(tokens: number) {
    if (tokens <= 0) return;
    this.first ||= tokens;
    this.last = tokens;
    this.spent += tokens;
  }

  // Another tool round entails both a decision and a later answer, usually
  // with an even larger prefix. Always allow the first evidence request.
  get shouldFinish() {
    return !!this.limit && this.spent > 0 && this.spent + 2 * this.last >= this.limit;
  }

  // A fresh attempt drops the old working transcript, so estimate its cost
  // using the first request, not the longest tool-filled context.
  get canRestart() {
    return !this.limit || this.spent + 2 * this.first < this.limit;
  }
}
