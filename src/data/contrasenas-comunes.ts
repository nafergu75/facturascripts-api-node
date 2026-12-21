/**
 * Contrasenas faciles de adivinar (AUT-11). La usa validarContrasena
 * (admin.service) en altas, restablecimientos y cambios de contrasena; no
 * afecta a las que ya estan guardadas.
 *
 * No es una lista de filtraciones (eso seria un fichero de 10.000 o mas
 * entradas que hay que traer de fuera): son las bases mas tipicas, en
 * castellano y en ingles, y la regla de abajo las amplia con lo que la gente
 * les pega delante o detras (numeros, anos, simbolos). Ir en un modulo .ts y
 * no en un .txt hace que viaje siempre con el codigo compilado (Vercel).
 *
 * Todo en minusculas, sin tildes y solo letras y cifras.
 */
const BASES = [
  // Genericas
  'password', 'passw0rd', 'p4ssw0rd', 'contrasena', 'contrasenya', 'micontrasena', 'nuevacontrasena',
  'clave', 'miclave', 'clavesecreta', 'secreto', 'secret', 'changeme', 'cambiame', 'cambiar',
  'temporal', 'provisional', 'letmein', 'welcome', 'bienvenido', 'bienvenida', 'hola', 'holamundo',
  'helloworld', 'acceso', 'login', 'entrar', 'admin', 'administrador', 'administradora',
  'administracion', 'administrator', 'usuario', 'usuaria', 'user', 'root', 'superusuario',
  'invitado', 'guest', 'prueba', 'pruebas', 'test', 'testing', 'demo', 'default',
  // Teclado y secuencias
  'qwerty', 'qwertyuiop', 'qwertyuiopasdfghjkl', 'asdf', 'asdfgh', 'asdfghjkl', 'zxcvbnm',
  'qazwsx', 'qazwsxedc', '1qaz2wsx', 'abc', 'abcd', 'abcdef', 'abcdefg', 'abcdefgh',
  'abcdefghijkl', 'aaa', 'xxx',
  // Afecto, nombres y aficiones tipicas
  'iloveyou', 'teamo', 'tequiero', 'amor', 'miamor', 'princesa', 'principe', 'superman',
  'batman', 'spiderman', 'pokemon', 'starwars', 'dragon', 'monkey', 'master', 'shadow',
  'sunshine', 'trustno1', 'football', 'futbol', 'baseball', 'soccer', 'barcelona', 'barca',
  'realmadrid', 'madrid', 'atletico', 'valencia', 'sevilla', 'betis', 'bilbao', 'athletic',
  'espana', 'spain', 'mexico', 'argentina',
  // Del oficio (app de contabilidad)
  'empresa', 'miempresa', 'contabilidad', 'contable', 'conta', 'factura', 'facturas',
  'facturacion', 'gestoria', 'asesoria', 'nomina', 'nominas', 'oficina', 'trabajo',
  'hacienda', 'aeat', 'verifactu', 'pyme', 'autonomo', 'sociedad',
  // Meses y estaciones
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre',
  'setiembre', 'octubre', 'noviembre', 'diciembre', 'primavera', 'verano', 'otono', 'invierno',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december', 'spring', 'summer', 'autumn', 'winter',
];

/*
 * Ampliacion (AUT-11, bloque 6): unas miles de bases mas, escritas a mano a
 * partir de las listas publicas de contrasenas mas usadas en castellano e
 * ingles. Van separadas por espacios para que el fichero no ocupe miles de
 * lineas. No hace falta escribirlas normalizadas: al montar el Set se les
 * aplica lo mismo que a la contrasena que se comprueba.
 */
const AMPLIADAS = [
  // Ingles: las mas usadas de las filtraciones publicas
  `password passwd pass pass123 passw0rd p@ssword p@ssw0rd pa55word pa55w0rd mypassword mypass newpassword
  oldpassword password1 iloveu iloveyou loveyou lovely loveme love lover lovers mylove babygirl baby babe
  princess prince angel angels angela sweet sweetie sweetheart honey honeybee sugar cutie cute beautiful
  pretty lovelove forever always friends friend bestfriend bff family happy happiness smile freedom
  whatever nothing something anything everything secret hidden private letmein letmeinnow welcome hello
  hellothere hithere hiya goodbye trustno trustnoone nobody somebody anybody qwerty azerty qwertz
  superman batman spiderman ironman wolverine hulk thor captain avengers marvel joker robin flash
  starwars yoda jedi skywalker vader darthvader chewbacca startrek matrix neo morpheus gandalf frodo
  hobbit sauron harrypotter hogwarts hermione voldemort pokemon pikachu charizard naruto sasuke goku
  vegeta dragonball dragonballz onepiece luffy sailormoon digimon minecraft fortnite roblox zelda mario
  luigi sonic tetris pacman nintendo playstation xbox gamer gaming counterstrike warcraft
  callofduty halo dota league legends master mastermind shadow monkey dragon tiger lion eagle falcon
  hawk wolf bear panda puppy kitten kitty doggy doggie cat dog horse mustang bronco cowboy cowboys
  hunter ranger buster soccer football baseball basketball hockey golf tennis rugby cricket
  boxing fighter killer slayer assassin ninja samurai warrior knight viking pirate sniper
  hacker hacking cracker computer internet google yahoo hotmail gmail outlook microsoft windows linux
  ubuntu apple iphone ipad macbook android samsung galaxy nokia sony huawei xiaomi motorola facebook
  instagram twitter tiktok whatsapp youtube netflix spotify amazon ebay paypal skype snapchat
  michael jennifer jessica ashley daniel david joshua matthew andrew christopher anthony william
  thomas robert richard charles joseph james john johnny jordan justin brandon tyler nicholas jason
  jonathan kevin brian steven eric ryan adam alex alexander alexandra amanda samantha sarah stephanie
  nicole melissa michelle elizabeth heather rebecca victoria natalie charlie george harry oliver jack
  jacob ethan logan lucas liam noah mason emma olivia sophia isabella mia ava emily abigail madison
  chloe grace lily hannah lauren rachel megan kayla taylor morgan maggie ginger pepper buddy bailey
  max maxwell rocky lucky toby bella molly daisy sadie coco oscar milo simba nala tigger
  cookie cookies cheese pizza burger chocolate candy banana apple orange cherry strawberry peanut
  butter cupcake muffin pumpkin cinnamon coffee whisky whiskey vodka tequila beer
  summer winter spring autumn sunshine sunny rainbow thunder lightning storm snow snowball
  diamond diamonds silver golden gold platinum crystal pearl ruby emerald sapphire
  money cash dollar dollars rich million millionaire business success winner loser
  freedom liberty america usa england london paris rome berlin tokyo newyork california texas florida
  chicago boston miami vegas lasvegas hollywood canada australia
  jesus christ jesuschrist god godisgood lord heaven angel blessed blessing faith hope charity
  peace love peaceandlove imagine destiny dream dreamer dreams believe miracle magic wizard
  ferrari porsche lamborghini mercedes mercedesbenz bmw audi volkswagen toyota honda nissan ford
  mustang chevrolet chevy corvette camaro harley harleydavidson ducati yamaha kawasaki suzuki
  nike adidas puma reebok converse vans gucci prada chanel
  metallica nirvana slipknot linkinpark eminem beatles queen madonna rihanna beyonce shakira
  justinbieber onedirection bts blackpink taylorswift
  qwerty qwertyui qwertyu qwertyuiop qwertyuiopasdfghjkl qwertyuiopasdfghjklzxcvbnm
  asdf asdfg asdfgh asdfghj asdfghjk asdfghjkl zxcv zxcvb zxcvbn zxcvbnm
  qaz qazwsx qazwsxedc qazwsxedcrfv qazxsw zaqwsx zaq1zaq1 zaq12wsx zaq1xsw2 1qaz2wsx 1qaz2wsx3edc
  1q2w3e 1q2w3e4r 1q2w3e4r5t 1q2w3e4r5t6y q1w2e3r4 q1w2e3r4t5 qweasd qweasdzxc qwe qweqwe qwerqwer
  asdasd asdqwe zxczxc zxcasd poiuytrewq poiuyt lkjhgfdsa lkjhgf mnbvcxz mnbvc
  ytrewq ewq dsa qwaszx qazxswedc wsxedc edcrfv rfvtgb tgbyhn yhnujm ujmik
  azertyuiop azertyui wxcvbn qsdfgh qwertzuiop asdfjkl jkl jkljkl
  abc abcd abcde abcdef abcdefg abcdefgh abcdefghi abcdefghij abc123 abcabc abcdabcd
  aaaa aaaaaa aaaaaaaa abab ababab xyz xyzxyz zzz zzzzzz
  test tester testing test123 testtest testuser demo demouser sample example
  admin admin123 administrator root toor superuser sysadmin webmaster manager supervisor
  guest user username login logon default system server database oracle mysql
  changeme changeit change temp temporary
  access accessdenied secure security protected unknown`,

  // Castellano: comunes en filtraciones de habla hispana
  `contrasena contrasenas micontrasena mipassword miclave clave claves clavesecreta claveacceso
  contrasenasegura contrasenanueva nuevaclave clavenueva cambiarclave cambiarcontrasena olvide
  noloses nolose nose nosequeponer ninguna nada algo cualquiera loquesea
  teamo teamomucho tequiero tequieromucho tequierotanto yoteamo yotequiero teadoro amor amores
  amorcito amormio miamor mivida vida mividaeres micielo cielo cielito corazon micorazon corazones
  carino micarino carinito tesoro mitesoro bebe mibebe nene nena nenita nenito bombon
  princesa miprincesa principe miprincipe reina mireina rey mirey hermosa hermoso bonita bonito
  linda lindo preciosa precioso guapa guapo chiquita chiquito gordita gordito flaca flaco
  angel angeles angelito angelita mariposa mariposas estrella estrellas luna lunita sol solecito
  cielo mar playa montana flores flor rosa rosas girasol margarita tulipan
  familia mifamilia felicidad feliz alegria amistad amigos amigas amigo amiga hermano hermana
  hermanos mama papa mami papi mamita papito madre padre abuela abuelo abuelita abuelito hijo hija
  hijos hijas tio tia primo prima novio novia esposo esposa marido mujer
  dios diosmio diosesamor diosteama diosesbueno jesus jesucristo cristo virgen virgendeguadalupe
  guadalupe maria mariadelmar espiritusanto aleluya bendicion bendecido bendecida fe esperanza
  milagro gloria santa santo
  chocolate chocolates helado galleta galletas caramelo pastel tarta fresa fresas manzana platano
  naranja limon sandia melon pina cereza paella tortilla jamon chorizo croqueta cerveza vino
  gato gatito gatita perro perrito perrita perrita cachorro conejo conejito osito oso tigre leon
  leona lobo lobita aguila halcon caballo dragon tortuga delfin ballena tiburon pantera mono
  pajaro paloma pollito pato
  futbol futbolista balon gol golazo campeon campeones campeona deporte
  musica cancion guitarra bateria piano rock rockandroll reggaeton salsa bachata flamenco
  ordenador computadora portatil movil telefono celular internet correo email
  escuela colegio instituto universidad estudiante profesor profesora maestro maestra clase
  casa micasa hogar calle ciudad pueblo barrio
  dinero plata pasta euros millonario rico suerte buenasuerte exito ganador
  secreto misecreto privado personal seguro seguridad
  hola holamundo holaque holaquetal holacomoestas buenas buenosdias buenastardes buenasnoches
  adios chao bienvenido bienvenida gracias porfavor
  rojo azul verde amarillo negro blanco morado rosa naranja gris
  uno dos tres cuatro cinco seis siete ocho nueve diez cien mil
  lunes martes miercoles jueves viernes sabado domingo
  navidad nochebuena reyes magos semanasanta fallas sanfermin feria
  pikachu pokemon naruto goku dragonball bob esponja bobesponja spiderman superman batman
  barbie hellokitty mickey mickeymouse minnie pluto snoopy garfield shrek
  maria jose juan antonio manuel francisco david javier carlos jesus daniel miguel rafael pedro
  pablo alejandro fernando luis sergio jorge alberto alvaro diego adrian raul enrique ramon vicente
  andres joaquin santiago victor ignacio eduardo roberto oscar mario marcos ruben ivan hugo martin
  gonzalo guillermo jaime nicolas rodrigo emilio julian tomas cristian cristina carmen ana isabel
  laura marta elena lucia sara paula pilar rocio raquel teresa beatriz silvia patricia rosa monica
  andrea irene nuria alicia sonia eva veronica natalia claudia julia lorena susana yolanda angela
  dolores mercedes manuela josefa francisca antonia concepcion inmaculada esther noelia sofia
  valeria martina daniela alba carla gabriela fernanda camila valentina ximena guadalupe
  lupita pepe paco pancho manolo nacho chema chus juanjo juanma josemaria joseluis juancarlos
  joseantonio josemanuel mariajose mariacarmen mariajesus marialuisa
  toby rocky lucas thor kira luna lola coco nala simba bimba chispa canela`,

  // Equipos de futbol (Espana, Europa y America) y selecciones
  `realmadrid realmadridcf madridista halamadrid hala madrid barcelona barca fcbarcelona barcelonista
  culer cule viscabarca visca atletico atleticomadrid atleticodemadrid atleti colchonero aupaatleti
  valencia valenciacf amuntvalencia amunt sevilla sevillafc sevillista betis realbetis betico
  viscaelbetis athletic athleticbilbao athleticclub bilbao realsociedad txuriurdin osasuna villarreal
  submarino celta celtadevigo deportivo depor deportivolacoruna espanyol rcdespanyol perico getafe
  levante levanteud granada malaga malagacf rayo rayovallecano mallorca rcdmallorca cadiz almeria
  alaves elche girona valladolid realvalladolid sporting sportingdegijon oviedo realoviedo racing
  zaragoza realzaragoza tenerife laspalmas hercules leganes eibar huesca numancia recreativo
  cordoba murcia castellon albacete burgos mirandes ponferradina cartagena
  manchester manchesterunited manutd united manchestercity mancity liverpool liverpoolfc ynwa
  chelsea arsenal gunners tottenham spurs everton newcastle westham astonvilla leeds leicester
  juventus juve milan acmilan inter intermilan internazionale roma asroma lazio napoli fiorentina
  bayern bayernmunich bayernmunchen borussia dortmund borussiadortmund schalke psg parissaintgermain
  marseille olympique lyon monaco ajax psv feyenoord benfica porto fcporto sporting sportinglisboa
  celtic rangers galatasaray fenerbahce besiktas
  boca bocajuniors river riverplate racingclub independiente sanlorenzo velez estudiantes
  america clubamerica chivas cruzazul pumas tigres monterrey rayados santos toluca
  flamengo corinthians palmeiras santosfc saopaulo gremio internacional colocolo universidad
  nacional millonarios penarol
  espana seleccion laroja mexico argentina colombia peru chile venezuela uruguay paraguay ecuador
  bolivia cuba brasil brazil portugal francia italia alemania inglaterra
  messi leomessi ronaldo cristiano cristianoronaldo cr7 neymar mbappe haaland benzema modric
  ramos sergioramos iniesta xavi puyol casillas ikercasillas torres fernandotorres raul zidane
  beckham maradona pele ronaldinho kaka lewandowski salah griezmann pedri gavi lamine vinicius
  nadal rafanadal federer alcaraz gasol pau fernandoalonso alonso`,

  // Ciudades y regiones de Espana y Latinoamerica
  `madrid barcelona valencia sevilla zaragoza malaga murcia palma laspalmas bilbao alicante cordoba
  valladolid vigo gijon hospitalet coruna lacoruna granada vitoria elche oviedo badalona cartagena
  terrassa jerez sabadell mostoles alcala pamplona almeria fuenlabrada leganes santander castellon
  burgos albacete getafe salamanca logrono huelva badajoz tarragona leon cadiz lleida marbella
  jaen ourense girona lugo caceres melilla ceuta guadalajara toledo pontevedra palencia ciudadreal
  zamora avila cuenca huesca segovia soria teruel benidorm torrevieja gandia sagunto
  andalucia cataluna catalunya galicia euskadi asturias cantabria navarra aragon extremadura
  castilla canarias baleares mallorca ibiza menorca tenerife granca lanzarote rioja
  bogota medellin cali barranquilla lima buenosaires rosario santiago caracas quito guayaquil
  montevideo asuncion lapaz habana guadalajara monterrey cancun tijuana puebla`,

  // Del oficio: contabilidad, facturacion, empresa y la propia app
  `conta contaapi contaaeat contabilidad contable contables contador contadora contaplus
  empresa empresas miempresa mipyme pyme pymes negocio minegocio sociedad sociedades autonomo
  autonoma autonomos emprendedor gestoria gestor gestora asesoria asesor asesora asesorfiscal
  fiscal fiscalidad tributario impuestos impuesto iva irpf retenciones modelo modelotrescientostres
  declaracion renta hacienda agenciatributaria aeat seguridadsocial tesoreria
  factura facturas facturacion facturar facturae verifactu ticketbai sii presupuesto presupuestos
  albaran albaranes pedido pedidos cliente clientes proveedor proveedores compras ventas cobros
  pagos banco bancos caja cajas tesoreria nomina nominas personal plantilla empleado empleados
  contrato contratos balance balances cuenta cuentas cuentasanuales libromayor diario asiento
  asientos cierre ejercicio inventario almacen stock producto productos servicio servicios
  oficina despacho trabajo trabajar trabajador curro curro123 jefe jefa director directora gerente
  gerencia administracion administrativo administrativa recepcion comercial ventas marketing
  informatica sistemas soporte usuario usuarios cuenta acceso accesos entrar login`,

  // Afijos tipicos con los que se empieza una contrasena
  `mipass mipasswd micuenta miacceso miusuario minombre minumero miclave mipin pin pincode codigo
  micodigo codigosecreto numero numeros`,
];

/** Como queda una base en el Set: igual que el nucleo de la contrasena, sin las cifras de los extremos. */
function normalizarBase(valor: string): string {
  return nucleoContrasena(valor).replace(/^\d+|\d+$/g, '');
}

export const CONTRASENAS_COMUNES: ReadonlySet<string> = new Set(
  [...BASES, ...AMPLIADAS.flatMap((bloque) => bloque.split(/\s+/))].map(normalizarBase).filter((b) => b !== ''),
);

/** Sin tildes, en minusculas y solo letras y cifras: «Contraseña-2026!» -> «contrasena2026». */
export function nucleoContrasena(valor: string): string {
  return valor
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const SECUENCIAS = ['01234567890123456789', '98765432109876543210', 'abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba', 'qwertyuiopasdfghjklzxcvbnm'];

/**
 * ¿Es facil de adivinar? Lo es si, quitando simbolos, tildes y los numeros de
 * delante y de detras, queda una base de la lista o nada (solo cifras); si es
 * un trozo de una secuencia (123456..., abcdef..., qwerty...) o un bloque
 * corto repetido (abcabcabcabc, 121212121212).
 */
export function esContrasenaComun(valor: string): boolean {
  const nucleo = nucleoContrasena(valor);
  const base = nucleo.replace(/^\d+|\d+$/g, '');
  if (base === '' || CONTRASENAS_COMUNES.has(base)) return true;
  if (nucleo.length >= 4 && SECUENCIAS.some((s) => s.includes(nucleo))) return true;
  return /^(.{1,4})\1+$/.test(nucleo);
}
