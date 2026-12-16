import { isFinalAnswerReuse } from "../base/continuation";

// Finalize the AI's task and return the answer to the user
export function finalAnswer(answer: string): string {
  if (isFinalAnswerReuse(answer)) {
    throw new Error(
      'Cannot pass "final_answer" when there is no previous assistant message to reuse. Only use "final_answer" if your immediately preceding assistant message already contains the complete answer; otherwise pass the full answer.'
    );
  }
  return answer;
}
