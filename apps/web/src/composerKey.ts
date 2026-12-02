export interface ComposerKeyInput {
  key: string;
  shiftKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  keyCode: number;
  sendDisabled: boolean;
  mobile: boolean;
}

export type ComposerKeyAction = "default" | "block" | "submit";

export const MOBILE_COMPOSER_MEDIA_QUERY = "(max-width: 820px)";

export function composerKeyAction(input: ComposerKeyInput): ComposerKeyAction {
  if (
    input.key !== "Enter"
    || input.shiftKey
    || input.isComposing
    || input.keyCode === 229
    || input.mobile
  ) {
    return "default";
  }
  if (input.repeat || input.sendDisabled) return "block";
  return "submit";
}
