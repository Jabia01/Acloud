// ACL-005: production sign-up is shown only when the web deployment is the
// production app, the launch is switched on and a notice version is published.
// The API independently enforces all of this; the page only decides what to show.
const day=/^\d{4}-\d{2}-\d{2}$/;
export function launchSignup(e:Record<string,string|undefined>=process.env):{open:true;noticeVersion:string}|{open:false}{
 if(e.APP_ENV!=='production'||e.LAUNCH_ENABLED!=='true'||!day.test(e.LAUNCH_NOTICE_VERSION??''))return{open:false};
 return{open:true,noticeVersion:e.LAUNCH_NOTICE_VERSION!};
}
