import type {
  DesignComment,
  DesignContextSnapshot,
  DesignControl,
  DesignControlOption,
  DesignEdit,
  DesignPatch,
  DesignSession,
  DesignSessionSummary,
  DesignVariant,
  PatchInput,
  VariantMetrics,
} from '../../core/schema.js';
import type {
  VerifyIssue,
  VerifyMatrixEntry,
  VerifySessionReport,
  VerifyVariantProbe,
} from '../../core/verify.js';

export type {
  DesignComment,
  DesignContextSnapshot,
  DesignControl,
  DesignControlOption,
  DesignEdit,
  DesignPatch,
  DesignSession,
  DesignSessionSummary,
  DesignVariant,
  PatchInput,
  VariantMetrics,
  VerifyIssue,
  VerifyMatrixEntry,
  VerifySessionReport,
  VerifyVariantProbe,
};

export interface DshStateFrame {
  type: 'open' | 'update' | 'patch' | 'review-wait' | 'review-submit' | 'snapshot';
  chatSessionId?: string;
  sessionId?: string;
  session?: DesignSession | null;
  sessions: DesignSessionSummary[];
  waitingReview: boolean;
  waitingSessionIds: string[];
  revision: number;
}

export interface DshLoadSessionResult {
  session: DesignSession | null;
  sessions: DesignSessionSummary[];
}

export interface DshSavePatchResult {
  session: DesignSession;
  patch: DesignPatch;
}

export interface DshSubmitReviewResult {
  session: DesignSession;
  patch: DesignPatch;
  summary: string;
  resolvedWaiters: number;
}
