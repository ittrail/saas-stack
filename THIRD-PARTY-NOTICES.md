# Third-party notices

SaaS Stack is under the MIT licence ([LICENSE](LICENSE)). The parts below come from
others and keep their own licences, in this repository and in the images built from it.
The licence texts sit beside the files, so they travel with them into the images.

## Keycloak's templates

Most FreeMarker templates of the Keycloak theme are changed copies of Keycloak's
templates of the same name (`theme/base/`):

- in `keycloak/themes/saas-stack/login/`, every template except `branding.ftl`,
  `legal-footer.ftl`, `legal-urls.ftl` and `terms-url.ftl`;
- in `keycloak/themes/saas-stack/email/text/`, every template except `legal-footer.ftl`.

Each of them says so in its first line. Keycloak is copyright Red Hat, Inc. and/or its
affiliates and other contributors, and licensed under the Apache License, Version 2.0:
[keycloak/themes/saas-stack/APACHE-LICENSE-2.0.txt](keycloak/themes/saas-stack/APACHE-LICENSE-2.0.txt).

The theme's other files are this project's own, under the MIT licence: the stylesheets,
the scripts, the images (the neutral logo and the overlay texture), the message bundles,
`email/html/template.ftl` and the templates named above as exceptions.

## Source Sans 3

The fonts in `keycloak/themes/saas-stack/login/resources/fonts/`,
`keycloak/themes/saas-stack/account/resources/fonts/` and `services/paygate/fonts/` are
Source Sans 3 by Adobe, with the Reserved Font Name "Source", licensed under the SIL Open
Font License, Version 1.1. `OFL.txt` beside each set of fonts carries the copyright and
the licence.
