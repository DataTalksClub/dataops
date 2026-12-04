const COURSE_LAUNCH_TYPES = new Set([
  'course',
  'course-ai-dev-tools',
  'course-ml-zoomcamp',
  'course-de-zoomcamp',
  'course-llm-zoomcamp',
  'course-mlops-zoomcamp',
  'course-sma-zoomcamp',
  'course-production-ai-agents-generative-media',
]);

export function isCourseLaunchType(type: string | null | undefined): boolean {
  return COURSE_LAUNCH_TYPES.has((type || '').toLowerCase());
}

/** Classify derived views while keeping each Template's stored type and configuration. */
export function templateTypeFamily(type: string): string {
  return isCourseLaunchType(type) ? 'course' : type;
}
