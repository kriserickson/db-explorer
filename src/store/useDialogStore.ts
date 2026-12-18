import { create } from 'zustand';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string | null;
  destructive?: boolean;
}

export interface PromptField {
  readOnly?: boolean;
  monospace?: boolean;
  key: string;
  label: string;
  defaultValue?: string;
  placeholder?: string;
  required?: boolean;
}

export interface PromptDialogOptions {
  title: string;
  message?: string;
  fields: PromptField[];
  confirmLabel?: string;
  cancelLabel?: string;
}

export interface ChoiceDialogOption<T extends string = string> {
  value: T;
  label: string;
  variant?: 'primary' | 'secondary' | 'default' | 'destructive';
}

export interface ChoiceDialogOptions<T extends string = string> {
  title: string;
  message: string;
  choices: ChoiceDialogOption<T>[];
}

type ActiveDialog =
  | {
      kind: 'confirm';
      options: ConfirmDialogOptions;
      resolve: (confirmed: boolean) => void;
    }
  | {
      kind: 'prompt';
      options: PromptDialogOptions;
      resolve: (values: Record<string, string> | null) => void;
    }
  | {
      kind: 'choice';
      options: ChoiceDialogOptions<string>;
      resolve: (value: string | null) => void;
    };

interface DialogStoreState {
  active: ActiveDialog | null;
  openConfirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  openPrompt: (options: PromptDialogOptions) => Promise<Record<string, string> | null>;
  openChoice: <T extends string>(options: ChoiceDialogOptions<T>) => Promise<T | null>;
  close: () => void;
}

export const useDialogStore = create<DialogStoreState>((set, get) => ({
  active: null,

  openConfirm: (options) =>
    new Promise<boolean>((resolve) => {
      const prev = get().active;
      if (prev) {
        if (prev.kind === 'confirm') prev.resolve(false);
        else prev.resolve(null);
      }
      set({ active: { kind: 'confirm', options, resolve } });
    }),

  openPrompt: (options) =>
    new Promise<Record<string, string> | null>((resolve) => {
      const prev = get().active;
      if (prev) {
        if (prev.kind === 'confirm') prev.resolve(false);
        else prev.resolve(null);
      }
      set({ active: { kind: 'prompt', options, resolve } });
    }),

  openChoice: <T extends string>(options: ChoiceDialogOptions<T>) =>
    new Promise<T | null>((resolve) => {
      const prev = get().active;
      if (prev) {
        if (prev.kind === 'confirm') prev.resolve(false);
        else prev.resolve(null);
      }
      set({
        active: {
          kind: 'choice',
          options: options as ChoiceDialogOptions<string>,
          resolve: (v) => resolve(v as T | null),
        },
      });
    }),

  close: () => set({ active: null }),
}));

export const confirmDialog = (options: ConfirmDialogOptions) => useDialogStore.getState().openConfirm(options);
export const alertDialog = (options: { title: string; message: string }) =>
  confirmDialog({ ...options, confirmLabel: 'Close', cancelLabel: null });
export const promptDialog = (options: PromptDialogOptions) => useDialogStore.getState().openPrompt(options);
export const choiceDialog = <T extends string>(options: ChoiceDialogOptions<T>) =>
  useDialogStore.getState().openChoice<T>(options);
