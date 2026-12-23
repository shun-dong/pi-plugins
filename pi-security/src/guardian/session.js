// Adapted from @mzwing/pi-permission-auto-review 1.0.2 (MIT).
import { serializeUnknown } from './text.js';
const TRUSTED_USER_INTERACTION_TOOLS = new Set([
    'ask_user_question',
    'plan_mode_question'
]);
function normalizeAnswer(value) {
    if (value === null || [
        'string',
        'number',
        'boolean'
    ].includes(typeof value)) {
        return value;
    }
    return Array.isArray(value) ? value.map(normalizeAnswer) : serializeUnknown(value);
}
function textFromContent(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (!Array.isArray(content)) {
        return serializeUnknown(content);
    }
    return content.map((block)=>{
        if (block.type === 'text' && typeof block.text === 'string') {
            return block.text;
        }
        return block.type === 'image' ? '[image omitted]' : '';
    }).filter(Boolean).join('\n');
}
function answerEvidence(answer) {
    const primary = answer.answer !== undefined && answer.answer !== null ? normalizeAnswer(answer.answer) : Array.isArray(answer.selected) && answer.selected.length > 0 ? answer.selected.map(normalizeAnswer) : undefined;
    const notes = typeof answer.notes === 'string' && answer.notes.length > 0 ? answer.notes : undefined;
    if (primary === undefined || notes === undefined) {
        return primary ?? notes;
    }
    return {
        selection: primary,
        notes
    };
}
function userAnswers(message, interactionCalls) {
    const { toolName, toolCallId, details } = message;
    if (typeof toolName !== 'string' || typeof toolCallId !== 'string' || !TRUSTED_USER_INTERACTION_TOOLS.has(toolName) || interactionCalls.get(toolCallId) !== toolName || message.isError !== false || details === null || typeof details !== 'object') {
        return undefined;
    }
    const { cancelled, answers } = details;
    if (cancelled !== false || !Array.isArray(answers) || answers.length === 0) {
        return undefined;
    }
    const evidence = [];
    for (const answer of answers){
        if (answer === null || typeof answer !== 'object') {
            return undefined;
        }
        const { question } = answer;
        const value = answerEvidence(answer);
        if (typeof question !== 'string' || question.length === 0 || value === undefined) {
            return undefined;
        }
        evidence.push({
            question,
            answer: value
        });
    }
    return evidence;
}
function note(index, label, text) {
    return text ? [
        {
            kind: 'note',
            index,
            label,
            text
        }
    ] : [];
}
function eventsFromMessage(message, index, interactionCalls) {
    switch(message.role){
        case 'user':
            {
                const text = textFromContent(message.content);
                return text ? [
                    {
                        kind: 'user',
                        index,
                        text
                    }
                ] : [];
            }
        case 'assistant':
            {
                const text = textFromContent(message.content);
                const calls = (Array.isArray(message.content) ? message.content : []).filter((block)=>block.type === 'toolCall').map((block, position)=>{
                    const id = typeof block.id === 'string' ? block.id : undefined;
                    const name = typeof block.name === 'string' ? block.name : typeof block.toolName === 'string' ? block.toolName : 'unknown';
                    if (id !== undefined && TRUSTED_USER_INTERACTION_TOOLS.has(name)) {
                        interactionCalls.set(id, name);
                    }
                    return {
                        kind: 'toolCall',
                        index,
                        position,
                        id,
                        name,
                        input: block.arguments
                    };
                });
                return [
                    ...text ? [
                        {
                            kind: 'assistant',
                            index,
                            text
                        }
                    ] : [],
                    ...calls
                ];
            }
        case 'toolResult':
            {
                const name = typeof message.toolName === 'string' ? message.toolName : 'unknown';
                const answers = userAnswers(message, interactionCalls);
                if (answers !== undefined) {
                    return [
                        {
                            kind: 'interaction',
                            index,
                            name,
                            answers
                        }
                    ];
                }
                return [
                    {
                        kind: 'toolResult',
                        index,
                        toolCallId: typeof message.toolCallId === 'string' ? message.toolCallId : undefined,
                        name,
                        text: textFromContent(message.content),
                        isError: message.isError === true
                    }
                ];
            }
        case 'bashExecution':
            return [
                {
                    kind: 'userBash',
                    index,
                    command: serializeUnknown(message.command),
                    output: serializeUnknown(message.output),
                    excluded: message.excludeFromContext === true
                }
            ];
        case 'branchSummary':
            return note(index, 'branchSummary', serializeUnknown(message.summary));
        case 'compactionSummary':
            return note(index, 'compactionSummary', serializeUnknown(message.summary));
        case 'custom':
            return note(index, 'custom', textFromContent(message.content));
        default:
            return [];
    }
}
export function decodeSession(entries) {
    const interactionCalls = new Map();
    return entries.flatMap((entry, index)=>{
        if (entry.type === 'message') {
            return eventsFromMessage(entry.message, index, interactionCalls);
        }
        if (entry.type === 'compaction' || entry.type === 'branch_summary') {
            return [
                {
                    kind: 'note',
                    index,
                    label: entry.type,
                    text: entry.summary
                }
            ];
        }
        return entry.type === 'custom_message' ? note(index, 'custom', textFromContent(entry.content)) : [];
    });
}
