import fs from 'node:fs';
import path from 'node:path';
import { EVIDENCE_LABELS, CAPTURE_STATE_LABELS, USAGE_TEXT } from './analytics-usage-text';
import {
  CORRECTION_PATH_LABELS,
  FINDING_ROWS,
  NOT_RECORDED,
  REVIEW_ROWS,
  REVIEW_STATE_LABELS,
} from './analytics-review-text';
import { FEATURE_DOC_MAP, parseFrontmatter } from './docs';

// Jest maps `?raw` imports to a stub, so read the guide that Vite bundles from disk.
const guide = parseFrontmatter(
  fs.readFileSync(path.join(__dirname, '../docs/guides/analytics.md'), 'utf8'),
);

describe('Analytics guide', () => {
  it('is the Help doc of the Analytics page', () => {
    expect(FEATURE_DOC_MAP.analytics).toBe(guide.slug);
    expect(guide.frontmatter.category).toBe('guides');
  });

  it('uses the labels of the page', () => {
    for (const label of [
      ...Object.values(EVIDENCE_LABELS),
      ...new Set(Object.values(CAPTURE_STATE_LABELS)),
      USAGE_TEXT.notLinked,
      USAGE_TEXT.limitsHeading,
      USAGE_TEXT.sharedHeading,
      ...Object.values(CORRECTION_PATH_LABELS),
      ...Object.values(REVIEW_ROWS),
      ...Object.values(FINDING_ROWS),
      ...Object.values(REVIEW_STATE_LABELS),
      NOT_RECORDED,
      'Unclassified',
      'removed from Board',
      'not reported',
      'incomplete: N rows have no value',
    ])
      expect(guide.content).toContain(label);
  });
});
