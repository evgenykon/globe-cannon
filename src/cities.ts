export interface City {
  name: string;
  country: string;
  lat: number;
  lon: number;
}

/** Заранее известный список городов (стартовый пульт). Координаты — центр города. */
export const CITIES: City[] = [
  { name: 'Москва', country: 'Россия', lat: 55.7558, lon: 37.6173 },
  { name: 'Санкт-Петербург', country: 'Россия', lat: 59.9343, lon: 30.3351 },
  { name: 'Новосибирск', country: 'Россия', lat: 55.0084, lon: 82.9357 },
  { name: 'Владивосток', country: 'Россия', lat: 43.1155, lon: 131.8855 },
  { name: 'Лондон', country: 'Великобритания', lat: 51.5074, lon: -0.1278 },
  { name: 'Париж', country: 'Франция', lat: 48.8566, lon: 2.3522 },
  { name: 'Берлин', country: 'Германия', lat: 52.52, lon: 13.405 },
  { name: 'Мадрид', country: 'Испания', lat: 40.4168, lon: -3.7038 },
  { name: 'Рим', country: 'Италия', lat: 41.9028, lon: 12.4964 },
  { name: 'Стамбул', country: 'Турция', lat: 41.0082, lon: 28.9784 },
  { name: 'Каир', country: 'Египет', lat: 30.0444, lon: 31.2357 },
  { name: 'Лагос', country: 'Нигерия', lat: 6.5244, lon: 3.3792 },
  { name: 'Найроби', country: 'Кения', lat: -1.2921, lon: 36.8219 },
  { name: 'Йоханнесбург', country: 'ЮАР', lat: -26.2041, lon: 28.0473 },
  { name: 'Дубай', country: 'ОАЭ', lat: 25.2048, lon: 55.2708 },
  { name: 'Тегеран', country: 'Иран', lat: 35.6892, lon: 51.389 },
  { name: 'Дели', country: 'Индия', lat: 28.6139, lon: 77.209 },
  { name: 'Мумбаи', country: 'Индия', lat: 19.076, lon: 72.8777 },
  { name: 'Бангкок', country: 'Таиланд', lat: 13.7563, lon: 100.5018 },
  { name: 'Сингапур', country: 'Сингапур', lat: 1.3521, lon: 103.8198 },
  { name: 'Пекин', country: 'Китай', lat: 39.9042, lon: 116.4074 },
  { name: 'Шанхай', country: 'Китай', lat: 31.2304, lon: 121.4737 },
  { name: 'Токио', country: 'Япония', lat: 35.6762, lon: 139.6503 },
  { name: 'Сеул', country: 'Южная Корея', lat: 37.5665, lon: 126.978 },
  { name: 'Сидней', country: 'Австралия', lat: -33.8688, lon: 151.2093 },
  { name: 'Мельбурн', country: 'Австралия', lat: -37.8136, lon: 144.9631 },
  { name: 'Окленд', country: 'Новая Зеландия', lat: -36.8485, lon: 174.7633 },
  { name: 'Нью-Йорк', country: 'США', lat: 40.7128, lon: -74.006 },
  { name: 'Лос-Анджелес', country: 'США', lat: 34.0522, lon: -118.2437 },
  { name: 'Чикаго', country: 'США', lat: 41.8781, lon: -87.6298 },
  { name: 'Анкоридж', country: 'США', lat: 61.2181, lon: -149.9003 },
  { name: 'Мехико', country: 'Мексика', lat: 19.4326, lon: -99.1332 },
  { name: 'Торонто', country: 'Канада', lat: 43.6532, lon: -79.3832 },
  { name: 'Ванкувер', country: 'Канада', lat: 49.2827, lon: -123.1207 },
  { name: 'Богота', country: 'Колумбия', lat: 4.711, lon: -74.0721 },
  { name: 'Лима', country: 'Перу', lat: -12.0464, lon: -77.0428 },
  { name: 'Сан-Паулу', country: 'Бразилия', lat: -23.5505, lon: -46.6333 },
  { name: 'Рио-де-Жанейро', country: 'Бразилия', lat: -22.9068, lon: -43.1729 },
  { name: 'Буэнос-Айрес', country: 'Аргентина', lat: -34.6037, lon: -58.3816 },
  { name: 'Рейкьявик', country: 'Исландия', lat: 64.1466, lon: -21.9426 },
];

export function randomCity(exclude?: City | null): City {
  const pool = CITIES.filter((c) => !exclude || c.name !== exclude.name);
  return pool[Math.floor(Math.random() * pool.length)];
}
