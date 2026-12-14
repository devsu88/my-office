import { strings } from './strings.it'

export interface SuggestedQuestionsProps {
  questions: readonly string[]
  disabled?: boolean
  onSelect: (question: string) => void
}

/** Curated static starter prompts (§4.4, FR-25): rendered only when >= 1 document is ready. */
export default function SuggestedQuestions({
  questions,
  disabled = false,
  onSelect,
}: SuggestedQuestionsProps) {
  if (questions.length === 0) return null
  return (
    <div className="suggested-questions" aria-label={strings.suggestedQuestionsLabel}>
      <p className="suggested-label">{strings.suggestedQuestionsLabel}</p>
      <div className="suggested-grid">
        {questions.map((q) => (
          <button
            key={q}
            type="button"
            className="suggested-item"
            disabled={disabled}
            onClick={() => onSelect(q)}
          >
            <span>{q}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
