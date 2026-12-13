// reCAPTCHA v3 for the public forms (login, forgot password, registration).
const siteKey = process.env.REACT_APP_RECAPTCHA_SITE_KEY || '';
let loading = null;

// Load Google's script once; resolves when grecaptcha is ready to execute.
const load = () => {
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `https://www.google.com/recaptcha/api.js?render=${siteKey}`;
      script.async = true;
      script.onload = () => window.grecaptcha.ready(resolve);
      script.onerror = () => {
        loading = null; // let the next submit try again
        reject(new Error('reCAPTCHA script failed to load'));
      };
      document.head.appendChild(script);
    });
  }
  return loading;
};

// Start loading as soon as a form mounts, so the first submit is fast.
export const preloadRecaptcha = () => {
  if (siteKey) load().catch(() => {});
};

// Waits for the script rather than giving up when it has not loaded yet:
// someone who presses Enter on an autofilled form straight away still gets a
// token. Returns null only when the site key is unset or Google is unreachable.
export const getRecaptchaToken = async (action) => {
  if (!siteKey) return null;
  try {
    await load();
    return await window.grecaptcha.execute(siteKey, { action });
  } catch (error) {
    console.error('reCAPTCHA error:', error);
    return null;
  }
};
