// The shared field is plain text. Recognize the prep format used in existing
// documents and keep each source span so editing one answer preserves the rest.
function parseInterviewQuestions(source) {
  const boundaries = [];
  for (const { 0: line, index } of source.matchAll(/^[^\r\n]+/gm)) {
    const question = /^(?:(\d+)[.)]\s+(.+\?)|Q(\d+):[ \t]+(.+))\s*$/i.exec(line);
    const topic = /^(?:#{1,6}[ \t]+(.+)|On:[ \t]+(.+)|(Intro|Closing))[ \t]*$/i.exec(line);
    if (/^(?:Internal mapping|Must-get):/i.test(line)) {
      boundaries.push({ kind: "text", index });
      break;
    }
    if (question) {
      boundaries.push({ kind: "question", index, line, number: question[1] || question[3] });
    } else if (topic) {
      boundaries.push({ kind: "topic", index, line, label: (topic[1] || topic[3] || line).trim() });
    }
  }
  if (!boundaries.some(({ kind }) => kind === "question")) return null;

  const parts = [{ kind: "text", raw: source.slice(0, boundaries[0].index) }];
  for (const [i, boundary] of boundaries.entries()) {
    const raw = source.slice(boundary.index, boundaries[i + 1]?.index ?? source.length);
    if (boundary.kind === "question") {
      const remainder = raw.slice(boundary.line.length);
      const answer = remainder.trim();
      const start = answer ? remainder.indexOf(answer) : 0;
      parts.push({
        ...boundary,
        answer,
        before: answer ? remainder.slice(0, start) : "",
        after: remainder.slice(start + answer.length),
      });
    } else {
      parts.push({ ...boundary, raw });
    }
  }
  return parts;
}

// The host view skips the guest-facing preamble before the first block
// ("Rough plan…", "Please bring one success, one failure…"): it is written
// for the guest's preparation, not for reading during the recording.
export function renderPodcastInterviewQuestions({ el, text, disabled, onEditAnswer, hostView = false }) {
  const parts = parseInterviewQuestions(text);
  if (!parts) return null;
  if (hostView) parts.shift();
  const list = el("div", "podcast-interview");
  list.dataset.podcastInterview = "";
  const saveAnswers = () => onEditAnswer(parts.map((part) => {
    if (part.kind !== "question") return part.raw;
    return part.line + part.before + part.answer + part.after;
  }).join(""));

  for (const part of parts) {
    if (part.kind === "topic") {
      list.append(el(onEditAnswer ? "h3" : "h4", "podcast-interview__topic", part.label));
      const context = part.raw.slice(part.line.length).trim();
      if (context) list.append(el("div", "podcast-host-block__text", context));
      continue;
    }
    if (part.kind === "text") {
      if (part.raw.trim()) list.append(el("div", "podcast-host-block__text", part.raw.trim()));
      continue;
    }
    const question = el("article", "podcast-interview__question");
    question.dataset.podcastQuestion = part.number;
    question.append(el(onEditAnswer ? "h4" : "h5", "podcast-interview__prompt", part.line.trim()));
    const response = el("div", "podcast-interview__answer");
    response.dataset.podcastAnswer = "";
    const answerBody = el("div", "podcast-host-block__text", part.answer);
    response.append(el("p", "podcast-interview__answer-label", "Guest answer"), answerBody);
    response.hidden = !part.answer;
    question.append(response);
    if (onEditAnswer) {
      const edit = el("details", "podcast-interview__edit");
      const summary = el("summary", "dk-button dk-button--secondary dk-button--sm");
      const updateLabel = () => {
        summary.textContent = part.answer.trim() ? "Edit answer" : "Add an answer";
        summary.setAttribute("aria-label", `${summary.textContent} to question ${part.number}`);
      };
      updateLabel();
      const input = el("textarea", "dk-textarea sponsor-doc-textarea");
      input.rows = 3;
      input.value = part.answer;
      input.disabled = Boolean(disabled);
      input.setAttribute("aria-label", `Guest answer to question ${part.number}`);
      input.addEventListener("input", () => {
        if (input.value && !part.before) part.before = part.after.includes("\r\n") ? "\r\n\r\n" : "\n\n";
        part.answer = input.value;
        answerBody.textContent = part.answer;
        response.hidden = !part.answer.trim();
        updateLabel();
        saveAnswers();
      });
      edit.append(summary, input);
      question.append(edit);
    }
    list.append(question);
  }
  return list;
}

export function mountPodcastInterviewEditor({ el, fieldWrap, top, control, busy, draftContent, updateCount, onSourceFieldEdit }) {
  const preview = el("div", "podcast-interview-preview");
  const refreshQuestions = () => {
    const questions = renderPodcastInterviewQuestions({
      el, text: control.value, disabled: busy,
      onEditAnswer: (value) => {
        control.value = value;
        draftContent.interviewQuestions = value;
        updateCount(value);
        onSourceFieldEdit();
      },
    });
    preview.replaceChildren(...(questions ? [questions] : []));
    return Boolean(questions);
  };
  if (!refreshQuestions()) {
    fieldWrap.append(top, control);
    return;
  }
  const rawEditor = el("details", "podcast-interview-preview__source");
  rawEditor.append(el("summary", "dk-button dk-button--secondary dk-button--sm", "Edit questions and full text"), top, control);
  rawEditor.addEventListener("toggle", () => {
    if (!rawEditor.open) refreshQuestions();
  });
  fieldWrap.append(rawEditor, preview);
}
