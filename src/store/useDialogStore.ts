import { create } from 'zustand';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

export interface PromptField {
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
    };

interface DialogStoreState {
  active: ActiveDialog | null;
  openConfirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  openPrompt: (options: PromptDialogOptions) => Promise<Record<string, string> | null>;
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

  close: () => set({ active: null }),
}));

export const confirmDialog = (options: ConfirmDialogOptions) => useDialogStore.getState().openConfirm(options);
export const promptDialog = (options: PromptDialogOptions) => useDialogStore.getState().openPrompt(options);
