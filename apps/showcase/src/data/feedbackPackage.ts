// The public npm package and the hosted integration ship independently.
export const feedbackPackage = {
  version: '0.4.0',
  destination:
    'Choose one destination for bug reports, requests and screenshots. Handle submissions in your app with onSubmit or send them to your own endpoint with ingestionUrl.',
  instructions:
    'In a React 18 or 19 app with Vite, render AppFeedback. Open the widget and submit a test message. The callback shows an alert and saves nothing. Replace it with your own handler before collecting feedback.',
  example: `import { FeedbackWidget } from '@saas-maker/feedback'
import '@saas-maker/feedback/dist/index.css'

export function AppFeedback() {
  return (
    <FeedbackWidget
      onSubmit={() => window.alert('Test received')}
    />
  )
}`,
};

export const installFeedback = `pnpm add @saas-maker/feedback@${feedbackPackage.version}`;
export const hostedFeedback = `The hosted inbox needs a separate integration. The npm widget at version ${feedbackPackage.version} does not accept a projectKey.`;
