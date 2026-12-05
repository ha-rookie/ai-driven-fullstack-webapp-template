import {validateNotificationPreferencePolicy} from "../../shared/notification-preferences";

/** Trusted WORKHUB reference registry; UI localization keys consumed in Phase 4. */
export const WORKHUB_NOTIFICATION_PREFERENCE_POLICY = validateNotificationPreferencePolicy({categories:[
 {key:"workflow",labelKey:"notification.preference.workflow",allowedChannels:["in_app","email"],mandatoryChannels:[],defaultChannels:["in_app"],digestAllowed:true,quietHoursAllowed:true},
 {key:"announcement",labelKey:"notification.preference.announcement",allowedChannels:["in_app","email"],mandatoryChannels:[],defaultChannels:["in_app"],digestAllowed:true,quietHoursAllowed:true},
 {key:"security",labelKey:"notification.preference.security",allowedChannels:["in_app","email"],mandatoryChannels:["in_app","email"],defaultChannels:[],digestAllowed:false,quietHoursAllowed:false},
 {key:"system",labelKey:"notification.preference.system",allowedChannels:["in_app","email"],mandatoryChannels:[],defaultChannels:["in_app"],digestAllowed:false,quietHoursAllowed:false},
]});
