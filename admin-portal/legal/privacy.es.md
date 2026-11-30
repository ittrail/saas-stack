# Política de privacidad

La presente política explica cómo **{{legalName}}** trata los datos personales cuando usted utiliza la plataforma **{{brandName}}** («la Plataforma»): la cuenta central con la que inicia sesión, los registros de consentimiento que la Plataforma conserva para usted y la gestión de suscripciones, créditos y licencias de las aplicaciones indicadas en el apartado 3. Está redactada para cumplir los artículos 13 y 14 del Reglamento General de Protección de Datos (RGPD).

## 1. Responsable del tratamiento

{{legalName}}  
{{address}}  
{{#email}}Correo electrónico: [{{email}}](mailto:{{email}})  {{/email}}
{{#phone}}Teléfono: {{phone}}  {{/phone}}

Nuestro aviso legal completo se encuentra en [{{imprintUrl}}]({{imprintUrl}}). Para cualquier pregunta sobre esta política y para ejercer sus derechos, escriba a {{#email}}[{{email}}](mailto:{{email}}){{/email}}{{^email}}la dirección indicada arriba{{/email}}.

## 2. Qué abarca esta política y qué no

La Plataforma es la capa común sobre la que funcionan varias aplicaciones. Esta política abarca lo que trata la **Plataforma**: su cuenta, cómo inicia sesión, lo que ha consentido y lo que paga. Lo que una **aplicación** hace con sus datos dentro de ella —los contenidos que crea allí, las funciones que utiliza— se describe en la política de privacidad propia de dicha aplicación, a la que la aplicación enlaza y que la Plataforma le muestra antes de que utilice la aplicación por primera vez. Cuando la misma entidad jurídica opera ambas, se aplican las dos políticas conjuntamente.

## 3. Las aplicaciones

{{#apps}}- **{{name}}**{{#domain}}, [{{domain}}]({{url}}){{/domain}}
{{/apps}}
{{^apps}}- las aplicaciones accesibles desde la página de inicio de la Plataforma en [{{portalUrl}}]({{portalUrl}}).
{{/apps}}

## 4. Qué tratamos, para qué y sobre qué base jurídica

### 4.1 Su cuenta

**Datos:** dirección de correo electrónico, nombre y apellidos, un hash de la contraseña (nunca la contraseña), el idioma que utiliza, si su dirección de correo electrónico está verificada, los segundos factores que configure (el secreto de una aplicación de autenticación o la clave pública de una llave de acceso, nunca una clave privada), los proveedores de identidad que haya vinculado y el identificador que nos facilitaron, la fecha de registro y las aplicaciones en las que ha iniciado sesión.

**Finalidad y base jurídica:** crear y gestionar la cuenta que usted solicitó e iniciar su sesión en las aplicaciones —ejecución de un contrato, art. 6.1.b) del RGPD—. Los segundos factores, la verificación del correo electrónico y el registro de las aplicaciones que utiliza sirven también a la seguridad de la cuenta y de la Plataforma —nuestro interés legítimo, art. 6.1.f) del RGPD—.

### 4.2 Inicio de sesión a través de un proveedor de identidad

Si inicia sesión a través de un proveedor de identidad externo (por ejemplo, una cuenta de Google o Microsoft), el proveedor nos envía su nombre, su dirección de correo electrónico y un identificador estable, y almacenamos la vinculación para que pueda volver a iniciar sesión de la misma manera. El proveedor sabrá que usted ha iniciado sesión en la Plataforma. Base jurídica: ejecución de un contrato, art. 6.1.b) del RGPD; usted eligió esta forma de iniciar sesión y puede desvincularla en la configuración de su cuenta. Lo que trata el propio proveedor se describe en su propia política de privacidad.

### 4.3 Sesiones y seguridad

**Datos:** identificadores de sesión, la dirección IP y la identificación del navegador de cada sesión, la hora de la última actividad y los eventos de inicio de sesión (inicios de sesión correctos, intentos fallidos, restablecimientos de contraseña, cierres de sesión).

**Finalidad y base jurídica:** mantener su sesión iniciada, permitirle ver y cerrar sus sesiones en otros dispositivos, detectar y bloquear el relleno de credenciales (credential stuffing) y otros ataques, y poder investigar un incidente de seguridad —nuestro interés legítimo en la seguridad de la Plataforma, art. 6.1.f) del RGPD, y nuestra obligación legal de proteger los datos que conservamos, art. 6.1.c) en relación con el art. 32 del RGPD—.

### 4.4 Registros de consentimiento

**Datos:** qué documentos (las condiciones de uso de la plataforma y los documentos de cada aplicación) aceptó o rechazó, qué versión, cuándo, en qué idioma, y la dirección IP y la identificación del navegador en ese momento.

**Finalidad y base jurídica:** poder demostrar que se celebró un contrato en las condiciones que se le mostraron y que se otorgó o denegó un consentimiento —nuestra obligación legal de demostrar el consentimiento, art. 7.1 del RGPD, y nuestro interés legítimo en poder acreditar lo acordado, art. 6.1.f) del RGPD—. Estos registros se conservan mientras exista la cuenta y, posteriormente, durante el plazo de prescripción (apartado 7).

### 4.5 Suscripciones, créditos y licencias

**Datos:** en qué plan de qué aplicación se encuentra, su período de facturación, sus fechas de inicio, renovación y finalización, si está cancelado o en pausa, su saldo de créditos y su historial, las claves de licencia que se le han emitido y su validez, el identificador que le asignó el proveedor de pagos y las facturas que se le han emitido.

**Finalidad y base jurídica:** prestar y facturar aquello a lo que se suscribió —ejecución de un contrato, art. 6.1.b) del RGPD—. Las facturas y los registros en que se basan se conservan además para cumplir la normativa contable y tributaria —obligación legal, art. 6.1.c) del RGPD—.

### 4.6 Pago

El pago lo procesa {{#paymentProvider}}**{{paymentProvider}}**{{/paymentProvider}}{{^paymentProvider}}nuestro proveedor de servicios de pago{{/paymentProvider}}. Los números de tarjeta, los datos bancarios y otras credenciales de pago se introducen en las propias páginas del proveedor de pagos, que es quien los conserva; **nunca vemos ni almacenamos el número completo de su tarjeta.** Recibimos del proveedor lo que necesitamos para saber que se ha producido un pago: el importe, la moneda, los últimos dígitos y el tipo del medio de pago, el nombre y la dirección de facturación que introdujo, el número de IVA que, en su caso, haya introducido, y los identificadores del proveedor para el cliente, la suscripción y el pago.{{#stripe}} Stripe actúa como proveedor de servicios de pago; el contrato de suscripción se celebra con nosotros.{{/stripe}}{{#paddle}} Paddle actúa como revendedor y vendedor registrado (merchant of record) —el vendedor que figura en la factura— y es responsable independiente del tratamiento de los datos de pago que trata.{{/paddle}} Base jurídica: ejecución de un contrato, art. 6.1.b) del RGPD, y normativa contable y tributaria, art. 6.1.c) del RGPD. La política de privacidad del propio proveedor de pagos describe lo que este trata.

### 4.7 Correos electrónicos que le enviamos

**Datos:** su dirección de correo electrónico y su nombre, el mensaje enviado, cuándo se envió y si se entregó.

**Finalidad y base jurídica:** la Plataforma le envía los mensajes que exigen la cuenta y el contrato: verificación del correo electrónico, restablecimiento de la contraseña y avisos sobre el inicio, la renovación, la modificación, el impago o la finalización de una suscripción, sobre los créditos comprados y sobre las licencias emitidas y su vencimiento. Se trata de comunicaciones contractuales, no de publicidad, y se envían con arreglo al art. 6.1.b) del RGPD. Conservamos un registro de lo enviado para que el mismo aviso no se envíe dos veces y para poder demostrar que se envió —interés legítimo, art. 6.1.f) del RGPD—. No enviamos correos electrónicos comerciales desde la Plataforma sin un consentimiento específico que puede retirar en cualquier momento, art. 6.1.a) del RGPD.

### 4.8 Registros técnicos

**Datos:** la dirección IP, la dirección solicitada, la hora, la identificación del navegador y el resultado de cada solicitud a la Plataforma, así como los diagnósticos de errores.

**Finalidad y base jurídica:** operar la Plataforma, detectar y corregir fallos y detectar abusos —interés legítimo, art. 6.1.f) del RGPD—. Los registros se conservan durante un período breve y fijo (apartado 7) y no se utilizan para elaborar perfiles.

## 5. Quién recibe sus datos

Recurrimos a proveedores de servicios que tratan datos por cuenta nuestra en virtud de contratos conformes con el art. 28 del RGPD («encargados del tratamiento»). Solo pueden tratar los datos para nuestros fines y siguiendo nuestras instrucciones:

- **Proveedores de alojamiento e infraestructura** que gestionan los servidores, las bases de datos y las redes en los que opera la Plataforma.
- **{{#paymentProvider}}{{paymentProvider}}{{/paymentProvider}}{{^paymentProvider}}Nuestro proveedor de servicios de pago{{/paymentProvider}}**, para los datos de pago del apartado 4.6{{#paddle}}, como responsable independiente del tratamiento en su función de vendedor registrado{{/paddle}}.
- **Proveedores de envío de correo electrónico** que transportan los mensajes del apartado 4.7.
- **Proveedores de identidad**, solo cuando usted elige iniciar sesión a través de uno de ellos (apartado 4.2), y solo con los datos que requiere dicho inicio de sesión; actúan como responsables independientes del tratamiento.

Al margen de lo anterior, solo comunicamos datos personales cuando la ley lo exige —a un tribunal o una autoridad con un requerimiento legítimo— o cuando usted nos lo ha pedido. No vendemos datos personales ni los compartimos con anunciantes.

## 6. Transferencias fuera del Espacio Económico Europeo

Operamos la Plataforma en el Espacio Económico Europeo. Cuando uno de los proveedores mencionados trate datos fuera del EEE, o en un país que no cuente con una decisión de adecuación de la Comisión Europea, la transferencia se basa en las cláusulas contractuales tipo de la Comisión (art. 46.2.c) del RGPD), junto con medidas complementarias cuando sea necesario, o en una decisión de adecuación. Puede solicitarnos una copia de las garantías aplicadas.

## 7. Cuánto tiempo conservamos los datos

- **Datos de la cuenta:** mientras exista la cuenta. Cuando usted elimine la cuenta (o nosotros le pongamos fin), la cuenta y todo lo indicado en los apartados 4.1 a 4.3 se eliminarán en un plazo de 30 días, salvo que una suscripción o una factura exijan un plazo más largo.
- **Registros de consentimiento:** mientras exista la cuenta y durante los 3 años siguientes, el plazo general de prescripción de las acciones derivadas del contrato; durante más tiempo si hay una reclamación concreta pendiente.
- **Suscripciones, facturas y registros de pago:** durante el plazo que establezca la normativa contable y tributaria del lugar de nuestro domicilio social —normalmente 7 años desde el final del año en que se emitió la factura— y no más.
- **Registros de envío de correo electrónico:** 12 meses.
- **Registros técnicos:** 30 días, salvo que un incidente requiera conservar un registro concreto durante más tiempo.
- **Registros de eventos de seguridad** (inicios de sesión, intentos fallidos): 90 días.

## 8. Cookies y almacenamiento local

La Plataforma solo instala las cookies que necesita para funcionar: una cookie de sesión que mantiene su sesión iniciada, una cookie que contiene el estado de un inicio de sesión en curso para que no pueda manipularse y una cookie que recuerda el idioma y el método de inicio de sesión que utilizó por última vez. Son estrictamente necesarias para un servicio que usted ha solicitado (art. 5.3 de la Directiva sobre la privacidad y las comunicaciones electrónicas) y no requieren consentimiento. No instalamos cookies de análisis, publicidad o seguimiento ni cargamos scripts de terceros en las páginas de la Plataforma.

## 9. Sus derechos

En las condiciones previstas en los artículos 15 a 22 del RGPD, usted tiene derecho a:

- **acceder** a los datos personales que conservamos sobre usted y recibir una copia;
- **rectificar** los datos inexactos o incompletos; la mayoría de ellos puede modificarlos usted mismo en la configuración de su cuenta;
- la **supresión**: puede eliminar su cuenta usted mismo en la configuración de su cuenta, en [{{accountUrl}}]({{accountUrl}}), lo que elimina todo salvo lo que el apartado 7 nos obliga a conservar;
- la **limitación** del tratamiento, en los casos previstos por el RGPD;
- la **portabilidad de los datos**: puede descargar los datos de su cuenta desde la configuración de su cuenta en un formato legible por máquina;
- **oponerse** al tratamiento basado en nuestros intereses legítimos (art. 21 del RGPD), por motivos relacionados con su situación particular, así como oponerse en cualquier momento a toda mercadotecnia directa;
- **retirar un consentimiento** que haya otorgado, con efectos para el futuro, sin que ello afecte a la licitud del tratamiento realizado antes de su retirada.

Para ejercer un derecho, escriba a {{#email}}[{{email}}](mailto:{{email}}){{/email}}{{^email}}la dirección indicada en el apartado 1{{/email}}. Podemos pedirle que confirme su identidad, normalmente escribiendo desde la dirección de correo electrónico de la cuenta.

También tiene derecho a **presentar una reclamación ante una autoridad de control**, en particular en el Estado miembro de la UE de su residencia habitual, de su lugar de trabajo o del lugar de la supuesta infracción. La autoridad competente respecto de nosotros es la autoridad de protección de datos del Estado en el que tenemos nuestro domicilio social (véase el aviso legal).

## 10. Seguridad

Las contraseñas se almacenan únicamente como hashes con sal. Todas las conexiones con la Plataforma están cifradas en tránsito. Las credenciales de pago nunca llegan a nuestros sistemas. Los secretos que la Plataforma debe conservar —por ejemplo, las credenciales del servidor de correo de una aplicación o sus claves de firma— se cifran en reposo. El acceso a los datos de producción está restringido a las personas que operan la Plataforma y queda registrado.

## 11. Ausencia de decisiones automatizadas

No tomamos decisiones sobre usted basadas únicamente en un tratamiento automatizado que produzcan efectos jurídicos en usted o le afecten significativamente de modo similar (art. 22 del RGPD). La suspensión de una suscripción tras un pago fallido es consecuencia de una regla que usted aceptó en las condiciones de uso de la plataforma, y siempre puede dirigirse a una persona al respecto.

## 12. Obligación de facilitar datos

No está obligado a facilitarnos ningún dato. Sin embargo, una cuenta no puede existir sin una dirección de correo electrónico y un medio para iniciar sesión, y un plan de pago no puede prestarse sin los datos de pago del apartado 4.6, por lo que estos son necesarios para utilizar la Plataforma y las partes de pago de las aplicaciones.

## 13. Cambios en esta política

Modificaremos esta política cuando cambien la Plataforma, nuestros proveedores o la ley. La versión vigente está siempre disponible en [{{privacyUrl}}]({{privacyUrl}}). Cuando un cambio afecte de forma sustancial a la manera en que tratamos sus datos, se lo comunicaremos por correo electrónico o en la Plataforma antes de que surta efecto.
