import type { Scenario } from './types';
import { number } from './Results';

export function ScenarioCompatibility({ scenario }: { scenario: Scenario }) {
  const processingTimes = new Map(scenario.processing_times.map(row => [
    JSON.stringify([row.cell_id, row.product_id]), row.minutes_per_unit,
  ]));

  return <section className="compatibility-section" aria-labelledby="compatibility-title">
    <div className="section-heading"><div><h3 id="compatibility-title">Product–cell compatibility</h3><p>Which products each cell can make, and the time needed per unit.</p></div></div>
    <div className="table-scroll" tabIndex={0} role="region" aria-label="Product–cell compatibility table">
      <table className="compatibility-table">
        <caption>Processing time in minutes per unit. — means the cell cannot produce that product.</caption>
        <thead><tr><th scope="col">Cell</th><th scope="col">Crew required</th>{scenario.products.map(product => <th scope="col" key={product.id}>{product.id}</th>)}</tr></thead>
        <tbody>{scenario.cells.map(cell => <tr key={cell.id}>
          <th scope="row">{cell.id}</th><td>{number(cell.crew_operators)} {cell.crew_operators === 1 ? 'operator' : 'operators'}</td>
          {scenario.products.map(product => {
            const minutes = processingTimes.get(JSON.stringify([cell.id, product.id]));
            return <td key={product.id}>{minutes == null ? <span className="muted" aria-label="Cannot produce">—</span> : number(minutes)}</td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
    <p className="compatibility-note">An outage removes available machine time; it does not change product–cell compatibility.</p>
  </section>;
}
