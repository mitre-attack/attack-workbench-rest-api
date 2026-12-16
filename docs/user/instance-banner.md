# Instance Banner API

`GET /api/config/instance-banner` returns the published banner without authentication. The JSON response contains `message` and `color`. A disabled banner returns `204 No Content`.

Administrators can use `GET /api/config/instance-banner/settings` to read the saved configuration and `PUT` on the same path to replace it. Both operations return `enabled`, `message`, and `color`. The message supports line breaks and up to 240 characters. Enabling the banner requires text. Supported colors are `amber`, `blue`, `green`, and `purple`.

To hide the banner while retaining the text and color, send the saved settings with `enabled` set to `false`.
